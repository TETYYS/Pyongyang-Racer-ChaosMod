# Statue asset for the Monument effect

`chaos/assets/kim-statue.json` + `kim-statue.png` are made from a Sketchfab photogrammetry scan (a `.blend` with one 817,000-triangle mesh
and a 2048 x 2048 texture holding **two mirrored statues side by side**, which is not in the repo). `bake.py` does the reduction in Blender:

```
blender -b <scan>.blend --python tools/statue/bake.py -- 1300 256 <out-prefix> lo
#                                                        tris  tex  output     which half (lo | hi)
```

1. Keeps one statue: faces on one side of the middle plane, then only the largest connected piece (a sleeve of the other statue pokes across).
2. Makes a low-poly copy: voxel remesh (the scan's UV seams stop the decimator at ~9000 triangles) and Collapse decimation to ~1300 triangles.
3. Smart-UV-unwraps the copy and bakes the diffuse colour of the full-detail mesh into a 256 x 256 image (Cycles, selected to active).
4. Writes `<out-prefix>.json` (`verts`, `uvs`, `tris`, `size`) in the game's model space (x sideways, y up, statue front towards -z; Blender
   metres, `chaos/effects/kim-statue-model.js` scales it) and `<out-prefix>.png`.

Cost: the statue adds about 7 ms per frame at 1300 triangles (measured as extra CPU time, Papervision renders every triangle in AS3), which is why
the effect only draws it within 13000 units (`VIEW_DIST`). The texture is sent to the game pixel by pixel (`setPixel` in AS3), so keep it at 256.
The scan's face has a few holes in the baked colour; it is only seen from a distance.
