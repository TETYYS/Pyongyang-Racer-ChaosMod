# Bakes the Northrop Grumman X-47B (a Sketchfab FBX: two aircraft, one with its wings folded, one spread; tiny landing-gear parts) into
# flat-coloured triangles for the "Flying american junk" effect's fly-by (chaos/effects/x47b-model.js). Run:
#   blender -b --python tools/x47b/bake.py -- <model dir with source/sketchfab.fbx and textures/x47b_d.png> chaos/assets/x47b.json [preview-prefix]
#
# Only the spread-wing aircraft is kept (the wider of the two objects), the small loose parts (wheels, struts) are dropped, and every
# triangle takes the colour of the diffuse texture at its centre, shaded by a fixed light baked into the colours (the game draws props
# unlit). The mesh is light enough (~1500 triangles) to be used as it is, without decimation.
#
# Output JSON (game model space as tools/spaag/bake.py: x sideways, y up, front towards -z, 65 units a metre, origin in the middle of the box):
#   verts, tris = [a, b, c, colour, ...] wound clockwise seen from outside (Papervision's front faces), pal, size { len, wid, h }
import bpy, bmesh, sys, json, os
import mathutils
import numpy as np

args = sys.argv[sys.argv.index('--') + 1:]
SRC, OUT = args[0], args[1]
PREVIEW = args[2] if len(args) > 2 else None
K = 65.0
MIN_PART = 2.0                    # metres: loose parts smaller than this ...
GEAR_Z = 1.0                      # ... and centred below this height (Blender z; the skin starts at ~1.0) are dropped: the landing gear
LIGHT = mathutils.Vector((0.4, -0.6, 0.9)).normalized()   # Blender space (z up); from above, a little to the side
AMBIENT, DIFFUSE, SHADE_STEP = 0.55, 0.55, 0.05

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.fbx(filepath=os.path.join(SRC, 'source', 'sketchfab.fbx'))
obs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
def width(o):
    xs = [(o.matrix_world @ v.co).x for v in o.data.vertices]
    return max(xs) - min(xs)
ob = max(obs, key=width)
print('kept', ob.name, 'of', [o.name for o in obs])

img = bpy.data.images.load(os.path.join(SRC, 'textures', 'x47b_d.png'))
W, H = img.size
px = np.empty(W * H * 4, dtype=np.float32); img.pixels.foreach_get(px); px = px.reshape(H, W, 4)

me = ob.data.copy(); me.transform(ob.matrix_world)
bm = bmesh.new(); bm.from_mesh(me)
bmesh.ops.triangulate(bm, faces=bm.faces)
# drop the landing gear: small loose parts hanging below the airframe (the small panels sitting on the skin stay)
seen, comps = set(), []
for v0 in bm.verts:
    if v0.index in seen: continue
    comp, stack = [], [v0]; seen.add(v0.index)
    while stack:
        v = stack.pop(); comp.append(v)
        for e in v.link_edges:
            w = e.other_vert(v)
            if w.index not in seen: seen.add(w.index); stack.append(w)
    comps.append(comp)
drop = []
for comp in comps:
    ext = max(max(c.co[i] for c in comp) - min(c.co[i] for c in comp) for i in range(3))
    zc = sum(c.co.z for c in comp) / len(comp)
    if ext < MIN_PART and zc < GEAR_Z: drop += comp
print('dropping', len(drop), 'verts of landing gear')
bmesh.ops.delete(bm, geom=drop, context='VERTS')
bm.verts.ensure_lookup_table(); bm.faces.ensure_lookup_table()
uv = bm.loops.layers.uv.active

co = np.array([v.co[:] for v in bm.verts])
lo, hi = co.min(axis=0), co.max(axis=0)
cx, cy, cz = (lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2
print('bounds', lo, hi, 'tris', len(bm.faces))

pal, pal_idx = [], {}
def srgb(v):
    return 1.055 * (v ** (1 / 2.4)) - 0.055 if v > 0.0031308 else 12.92 * v
def colour_of(rgb, normal):
    k = AMBIENT + DIFFUSE * max(0.0, normal.dot(LIGHT))
    k = round(min(1.1, k) / SHADE_STEP) * SHADE_STEP
    rgb = tuple(min(255, round(c * 255 * k / 8) * 8) for c in rgb)
    c = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2]
    if c not in pal_idx: pal_idx[c] = len(pal); pal.append(c)
    return pal_idx[c]
def texel(u, v):
    r, g, b, a = px[min(H - 1, int((v % 1.0) * H)), min(W - 1, int((u % 1.0) * W))]
    return (srgb(float(r)), srgb(float(g)), srgb(float(b)))

verts, idx = [], {}
for v in bm.verts:
    c = v.co
    verts += [round((c.x - cx) * K, 2), round((c.z - cz) * K, 2), round(-(c.y - cy) * K, 2)]
tris = []
for f in bm.faces:
    us = [l[uv].uv for l in f.loops]
    u, vv = sum(t[0] for t in us) / 3, sum(t[1] for t in us) / 3
    a, b, c = [v.index for v in f.verts]
    tris += [a, c, b, colour_of(texel(u, vv), f.normal)]
data = {'verts': verts, 'tris': tris, 'pal': pal,
        'size': {'len': round((hi[1] - lo[1]) * K), 'wid': round((hi[0] - lo[0]) * K), 'h': round((hi[2] - lo[2]) * K)}}
print('tris', len(tris) // 4, 'pal', len(pal), 'size', data['size'])
json.dump(data, open(OUT, 'w'), separators=(',', ':'))

if PREVIEW:
    for o in list(bpy.context.scene.objects): bpy.data.objects.remove(o)
    m = bpy.data.meshes.new('x47b')
    m.from_pydata([(verts[j] / K, -verts[j + 2] / K, verts[j + 1] / K) for j in range(0, len(verts), 3)], [],
                  [(tris[j], tris[j + 2], tris[j + 1]) for j in range(0, len(tris), 4)])
    for rgb in pal:
        mt = bpy.data.materials.new('m')
        mt.diffuse_color = (((rgb >> 16) & 255) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255, 1)
        m.materials.append(mt)
    for j, p in enumerate(m.polygons): p.material_index = tris[j * 4 + 3]
    bpy.context.collection.objects.link(bpy.data.objects.new('x47b', m))
    sc = bpy.context.scene
    sc.render.engine = 'BLENDER_WORKBENCH'
    sc.display.shading.light = 'FLAT'; sc.display.shading.color_type = 'MATERIAL'; sc.display.shading.show_backface_culling = True
    sc.render.resolution_x = 900; sc.render.resolution_y = 700
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); sc.collection.objects.link(cam); sc.camera = cam
    cam.data.type = 'ORTHO'; cam.data.ortho_scale = 24
    for name, d in [('top', (0, 0.001, 1)), ('under', (0, 0.001, -1)), ('game', (0.6, -0.8, 0.5)), ('front', (0, -1, 0.1))]:
        d = mathutils.Vector(d).normalized()
        cam.location = d * 40
        cam.rotation_euler = (-d).to_track_quat('-Z', 'Y').to_euler()
        sc.render.filepath = f'{PREVIEW}_{name}.png'
        bpy.ops.render.render(write_still=True)
