# Reduces the TM-46 anti-tank mine (Sketchfab FBX: Base, Fuse, Handle, Hinge, PBR textures) to ~300 flat-coloured triangles for the
# Trollface, Mine effect (chaos/effects/troll-mine.js). Run:
#   blender -b --python tools/mine/bake.py -- "<Landmine2.fbx>" <total triangles> chaos/assets/mine.json
#
# Output JSON (game model space: x sideways, y up, origin = the middle of the underside, units = world units of the landed mine):
#   verts, tris ([a, b, c, colour, ...], colour indexes `pal`), pal, radius (of the body), height
import bpy, bmesh, sys, json
import numpy as np

args = sys.argv[sys.argv.index('--') + 1:]
FBX, TOTAL, OUT = args[0], int(args[1]), args[2]
DIAMETER = 190.0                  # the landed mine is this wide in game units (a car is 124 wide, a lane ~ 430): visible from far, still dodgeable

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.fbx(filepath=FBX)

# flat colours picked from the textures (olive drab body, rusty brown patches, greyish-green fuse)
COLOURS = {'Base': 0x9c9440, 'Handle': 0x7d7940, 'Hinge': 0xa0663a, 'Fuse': 0xb8b48c}
SHARE = {'Base': 0.55, 'Handle': 0.2, 'Hinge': 0.05, 'Fuse': 0.2}   # how the triangle budget is split

def world_mesh(o):
    me = o.data.copy()
    me.transform(o.matrix_world)
    return me

def decimated(o, target):
    ob = bpy.data.objects.new(o.name + '_low', world_mesh(o))
    bpy.context.collection.objects.link(ob)
    bpy.context.view_layer.objects.active = ob
    for x in bpy.context.view_layer.objects: x.select_set(False)
    ob.select_set(True)
    bm = bmesh.new(); bm.from_mesh(ob.data); bmesh.ops.triangulate(bm, faces=bm.faces); bm.to_mesh(ob.data); bm.free()
    cur = len(ob.data.polygons)
    mod = ob.modifiers.new('d', 'DECIMATE'); mod.decimate_type = 'COLLAPSE'; mod.ratio = min(1.0, target / cur)
    bpy.ops.object.modifier_apply(modifier='d')
    print(o.name, cur, '->', len(ob.data.polygons))
    return ob

parts = {n: decimated(bpy.data.objects[n], int(TOTAL * SHARE[n])) for n in COLOURS}
pal = [COLOURS[n] for n in COLOURS]

# bounds of everything: centre on x/z (the body), bottom at y = 0
allv = np.concatenate([np.array([v.co[:] for v in ob.data.vertices]) for ob in parts.values()])
lo, hi = allv.min(0), allv.max(0)
print('bounds', lo, hi)
# Blender is z-up: game (x, up, z) = (x, z, -y)
bv = np.array([v.co[:] for v in parts['Base'].data.vertices])   # the round body (the handle sticks out on one side)
cx, cy = (bv[:, 0].min() + bv[:, 0].max()) / 2, (bv[:, 1].min() + bv[:, 1].max()) / 2
k = DIAMETER / (bv[:, 0].max() - bv[:, 0].min())
verts, tris = [], []
for ci, (n, ob) in enumerate(parts.items()):
    base = len(verts) // 3
    for v in ob.data.vertices:
        x, y, z = v.co
        verts += [round((x - cx) * k, 2), round((z - lo[2]) * k, 2), round(-(y - cy) * k, 2)]
    for p in ob.data.polygons:
        a, b, c = p.vertices
        tris += [base + a, base + c, base + b, ci]      # (the flip of y -> -z reverses the winding)
v = np.array(verts).reshape(-1, 3)
print('tris', len(tris) // 4, 'min', v.min(0), 'max', v.max(0))
json.dump({'verts': verts, 'tris': tris, 'pal': pal, 'radius': round(DIAMETER / 2, 1), 'height': round(float(v[:, 1].max()), 1)}, open(OUT, 'w'), separators=(',', ':'))
