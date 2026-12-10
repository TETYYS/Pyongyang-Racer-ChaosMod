# Reduces the RPG-7 model (a Sketchfab-style FBX: 10,300-triangle launcher + 3,300-triangle rocket, PBR textures) to a few hundred
# flat-coloured triangles for the Griefer trollface effect (chaos/effects/assault-model.js). Run:
#   blender -b --python tools/rpg/bake.py -- "<export 2.fbx>" <launcher tris> <rocket tris> chaos/assets/rpg.json
#
# Output JSON (game model space: x sideways, y up, muzzle towards -z, metres * `k`; origin = the shoulder rest on the tube axis):
#   launcher: { verts, tris }      tris = [a, b, c, colour, ...], colour indexes `pal`
#   rocket:   { verts, tris }      already moved into the loaded position (tail inside the muzzle, warhead outside)
#   pal, muzzle (distance from the origin to the tip of the loaded rocket), grips (rear, front: [y, f] hand positions)
import bpy, bmesh, sys, json
import numpy as np

args = sys.argv[sys.argv.index('--') + 1:]
FBX, LTRIS, RTRIS, OUT = args[0], int(args[1]), int(args[2]), args[3]
K = 1100.0                       # game units per Blender unit: the launcher (0.083) comes out ~91 units long, a 175-unit man's RPG
SHOULDER_Y = -0.032              # the point of the tube that rests on the shoulder (Blender y; the muzzle is towards +y)
FIN_Y = -0.0044                  # the rocket's fin ring, which sits at the muzzle when loaded
MUZZLE_Y = 0.026

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.fbx(filepath=FBX)

def world_mesh(o):
    me = o.data.copy()
    me.transform(o.matrix_world)
    return me

def decimated(o, target):
    ob = bpy.data.objects.new(o.name + "_low", world_mesh(o))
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

COLOURS = {   # material -> 0xRRGGBB (flat: the textures are tiny details over these base colours)
    'black_metal': 0x2a2c2e, 'plastek': 0x3b3d3a, 'wood': 0x7a4e2c, 'with_metal': 0x6c6f70, 'bast': 0x5a5f50, 'rocket': 0x586245,
}
pal, pal_idx = [], {}
def colour_of(name):
    if name not in pal_idx:
        pal_idx[name] = len(pal); pal.append(COLOURS[name])
    return pal_idx[name]

def export(ob, shift, srcmats):
    me = ob.data
    n = len(me.vertices)
    co = np.empty(n * 3, dtype=np.float32); me.vertices.foreach_get('co', co); co = co.reshape(-1, 3) + np.array(shift)
    # Blender (x, y fwd, z up) -> game (x, up, -fwd): origin on the tube axis at the shoulder
    out = []
    for x, y, z in co:
        out += [round(float(x) * K, 2), round(float(z) * K, 2), round(-float(y) * K, 2)]
    tris = []
    for p in me.polygons:
        a, b, c = p.vertices
        tris += [a, b, c, colour_of(srcmats[p.material_index])]
    return {'verts': out, 'tris': tris}

launcher_src = bpy.data.objects['pCube12']; rocket_src = bpy.data.objects['pCylinder8']
lmats = [m.name for m in launcher_src.data.materials]; rmats = [m.name for m in rocket_src.data.materials]
L = decimated(launcher_src, LTRIS); R = decimated(rocket_src, RTRIS)

# tube axis: the flared rear part is a body of revolution about it
def verts_world(ob):
    n = len(ob.data.vertices); co = np.empty(n * 3, dtype=np.float32); ob.data.vertices.foreach_get('co', co); return co.reshape(-1, 3)
lv = verts_world(L)
rear = lv[lv[:, 1] < -0.03]
axis_x, axis_z = (rear[:, 0].min() + rear[:, 0].max()) / 2, (rear[:, 2].min() + rear[:, 2].max()) / 2
rv = verts_world(R)
rocket_axis = ((rv[:, 0].min() + rv[:, 0].max()) / 2, (rv[:, 2].min() + rv[:, 2].max()) / 2)
print('launcher axis', axis_x, axis_z, 'rocket axis', rocket_axis, 'launcher y', lv[:, 1].min(), lv[:, 1].max())

lshift = (-axis_x, -SHOULDER_Y, -axis_z)
# the rocket: onto the tube axis, fin ring at the muzzle
rshift = (-rocket_axis[0], MUZZLE_Y - FIN_Y - SHOULDER_Y, -rocket_axis[1])      # centred on the tube axis (x = z = 0 after the launcher's shift)
data = {'launcher': export(L, lshift, lmats), 'rocket': export(R, rshift, rmats), 'pal': pal}
rl = np.array(data['rocket']['verts']).reshape(-1, 3)
data['muzzle'] = round(float(-rl[:, 2].min()), 1)
data['tail'] = round(float(-rl[:, 2].max()), 1)
# the grips (Blender y of the two hand-holds, measured on the side view): rear = the lower hanger, front = the pistol grip
data['grips'] = [[round(-0.0105 * K, 1), round(-(-0.0023 - SHOULDER_Y) * K, 1)], [round(-0.0105 * K, 1), round(-(0.0085 - SHOULDER_Y) * K, 1)]]
for part in ('launcher', 'rocket'):
    v = np.array(data[part]['verts']).reshape(-1, 3)
    print(part, 'tris', len(data[part]['tris']) // 4, 'min', v.min(0), 'max', v.max(0))
json.dump(data, open(OUT, 'w'), separators=(',', ':'))
