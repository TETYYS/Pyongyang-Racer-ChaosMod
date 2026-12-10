import bpy, bmesh, sys, json, math
import numpy as np
args = sys.argv[sys.argv.index('--')+1:]
TARGET = int(args[0]); TEXSIZE = int(args[1]); OUT = args[2]; SIDE = args[3]
H = bpy.data.objects['Mesh_0']; me = H.data
n = len(me.vertices)
co = np.empty(n*3, dtype=np.float32); me.vertices.foreach_get('co', co); co = co.reshape(-1,3)
ymid = 0.5*(co[:,1].min()+co[:,1].max())
pc = np.empty(len(me.polygons)*3, dtype=np.float32); me.polygons.foreach_get('center', pc); pc = pc.reshape(-1,3)
drop = (pc[:,1] > ymid) if SIDE == 'lo' else (pc[:,1] < ymid)
bm = bmesh.new(); bm.from_mesh(me); bm.faces.ensure_lookup_table()
bmesh.ops.delete(bm, geom=[bm.faces[i] for i in np.nonzero(drop)[0]], context='FACES')
bm2 = bm.copy(); bmesh.ops.remove_doubles(bm2, verts=bm2.verts, dist=1e-5)
# drop everything not connected to the biggest island
bm.verts.ensure_lookup_table()
seen=set(); islands=[]
bm.free(); bm = bm2; bm.verts.ensure_lookup_table()
for v in bm.verts:
    if v.index in seen or not v.link_faces: continue
    stack=[v]; seen.add(v.index); comp=[]
    while stack:
        a=stack.pop(); comp.append(a)
        for e in a.link_edges:
            b=e.other_vert(a)
            if b.index not in seen: seen.add(b.index); stack.append(b)
    islands.append(comp)
islands.sort(key=len, reverse=True)
print("islands", [len(i) for i in islands[:6]], len(islands))
for comp in islands[:6]:
    a = np.array([v.co[:] for v in comp]); print("  island", len(comp), a.min(0).round(3), a.max(0).round(3))
kill=[v for comp in islands[1:] for v in comp]
bmesh.ops.delete(bm, geom=kill, context='VERTS')
bm.to_mesh(me); bm.free()
print("high tris", len(me.polygons))
# low-poly copy without uvs
L = H.copy(); L.data = H.data.copy(); L.name = 'Low'
bpy.context.collection.objects.link(L)
for uv in list(L.data.uv_layers): L.data.uv_layers.remove(uv)
bpy.context.view_layer.objects.active = L
for o in bpy.context.view_layer.objects: o.select_set(False)
L.select_set(True)
rm = L.modifiers.new('rm','REMESH'); rm.mode='VOXEL'; rm.voxel_size=0.012; rm.adaptivity=0.0
bpy.ops.object.modifier_apply(modifier='rm')
print('remeshed', len(L.data.polygons))
for it in range(12):
    cur = len(L.data.polygons)
    print("pass", it, cur)
    if cur <= TARGET*1.05: break
    mod = L.modifiers.new('dec', 'DECIMATE'); mod.decimate_type='COLLAPSE'; mod.ratio = max(TARGET/cur, 0.25)
    bpy.ops.object.modifier_apply(modifier='dec')
print("low tris", len(L.data.polygons))
bm = bmesh.new(); bm.from_mesh(L.data); bmesh.ops.triangulate(bm, faces=bm.faces); bm.to_mesh(L.data); bm.free()
# unwrap
L.data.uv_layers.new(name='UVMap')
bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.004, area_weight=0.6, correct_aspect=True, scale_to_bounds=True)
bpy.ops.object.mode_set(mode='OBJECT')
# bake
img = bpy.data.images.new('bake', TEXSIZE, TEXSIZE, alpha=False); img.generated_color=(0.15,0.12,0.1,1)
mat = bpy.data.materials.new('lowmat'); mat.use_nodes=True
node = mat.node_tree.nodes.new('ShaderNodeTexImage'); node.image = img
mat.node_tree.nodes.active = node
L.data.materials.clear(); L.data.materials.append(mat)
sc = bpy.context.scene
sc.render.engine='CYCLES'; sc.cycles.device='CPU'; sc.cycles.samples=1
for o in bpy.context.view_layer.objects: o.select_set(False)
H.select_set(True); L.select_set(True); bpy.context.view_layer.objects.active = L
bpy.ops.object.bake(type='DIFFUSE', pass_filter={'COLOR'}, use_selected_to_active=True, cage_extrusion=0.05, max_ray_distance=0.4, margin=6, margin_type='EXTEND')
img.filepath_raw = OUT + ".png"; img.file_format='PNG'
img.save()
# export low mesh
m2 = L.data; m2.calc_loop_triangles(); uvl = m2.uv_layers[0].data
vc = np.empty(len(m2.vertices)*3, dtype=np.float32); m2.vertices.foreach_get('co', vc); vc = vc.reshape(-1,3)
cx = 0.5*(vc[:,0].min()+vc[:,0].max()); cy = 0.5*(vc[:,1].min()+vc[:,1].max()); zmin = vc[:,2].min()
verts=[]; uvs=[]; tris=[]; key={}
for lt in m2.loop_triangles:
    idx=[]
    for li, vi in zip(lt.loops, lt.vertices):
        uv = uvl[li].uv
        k=(vi, round(uv[0],5), round(uv[1],5))
        if k not in key: key[k]=len(verts); verts.append(vc[vi]); uvs.append((uv[0],uv[1]))
        idx.append(key[k])
    tris.append(idx)
verts=np.array(verts); uvs=np.array(uvs); tris=np.array(tris)
out = np.stack([-(verts[:,1]-cy), verts[:,2]-zmin, -(verts[:,0]-cx)], 1)
json.dump({"verts":[round(float(v),4) for v in out.ravel()], "uvs":[round(float(v),4) for v in uvs.ravel()], "tris":[int(t) for t in tris.ravel()],
  "size":[float(out[:,0].max()-out[:,0].min()), float(out[:,1].max()), float(out[:,2].max()-out[:,2].min())], "tex":[TEXSIZE,TEXSIZE]}, open(OUT+".json","w"), separators=(",",":"))
print("DONE", len(verts), "verts", len(tris), "tris")
H.hide_render = True; H.hide_viewport = True
bpy.ops.wm.save_as_mainfile(filepath=OUT + ".blend")
