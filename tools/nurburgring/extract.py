"""Step 1 (Blender): dump the Nuerburgring GLB as per-material raw arrays.

    blender -b --python tools/nurburgring/extract.py -- <model.glb> <out_dir>

Writes <out_dir>/<NN>_<material>.{pos,uv,idx}: float32 xyz (Blender world space, Z up, metres),
float32 uv, uint32 triangle indices, plus <out_dir>/index.json (material -> texture file name).
"""
import array
import json
import os
import sys

import bpy

glb, out = sys.argv[sys.argv.index("--") + 1:][:2]
os.makedirs(out, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=glb)

index = {}
for ob in bpy.context.scene.objects:
    if ob.type != "MESH":
        continue
    me = ob.data
    me.calc_loop_triangles()
    mw = ob.matrix_world
    nv = len(me.vertices)
    co = [0.0] * (nv * 3)
    me.vertices.foreach_get("co", co)
    uvl = me.uv_layers.active
    uv = [0.0] * (len(me.loops) * 2)
    if uvl:
        uvl.data.foreach_get("uv", uv)
    tris = me.loop_triangles
    nt = len(tris)
    tv = [0] * (nt * 3)
    tl = [0] * (nt * 3)
    tm = [0] * nt
    tris.foreach_get("vertices", tv)
    tris.foreach_get("loops", tl)
    tris.foreach_get("material_index", tm)
    # world positions
    wp = []
    for i in range(nv):
        v = mw @ me.vertices[i].co
        wp.append((v.x, v.y, v.z))
    per = {}
    for t in range(nt):
        per.setdefault(tm[t], []).append(t)
    for mi, tl_ in per.items():
        mat = me.materials[mi] if mi < len(me.materials) else None
        name = mat.name if mat else "none"
        tex = None
        if mat and mat.use_nodes:
            for n in mat.node_tree.nodes:
                if n.type == "TEX_IMAGE" and n.image:
                    tex = n.image.name
                    break
        # un-index per corner so each triangle has its own uv
        pos = array.array("f")
        uvs = array.array("f")
        for t in tl_:
            for k in range(3):
                x, y, z = wp[tv[t * 3 + k]]
                pos.extend((x, y, z))
                lp = tl[t * 3 + k]
                uvs.extend((uv[lp * 2], uv[lp * 2 + 1]))
        base = "%02d_%s" % (mi, name)
        pos.tofile(open(os.path.join(out, base + ".pos"), "wb"))
        uvs.tofile(open(os.path.join(out, base + ".uv"), "wb"))
        index[base] = {"material": name, "texture": tex, "tris": len(tl_)}
        print(base, tex, len(tl_))
json.dump(index, open(os.path.join(out, "index.json"), "w"), indent=1)
