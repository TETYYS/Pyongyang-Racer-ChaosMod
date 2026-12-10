# Nürburgring (second course)

`2.dat` in the game folder is the level file of the second course; the game loads `<g_TrackID>.dat`, so the intro's
"Nürburgring" button only has to set `g_TrackID = 2` (see `tools/tracks.py`). `2.dat` is a build artifact, like
`PYracer_chaos.swf`: deploy it next to `1.dat`, rebuild it with the scripts here only when changing the course.

The course is rebuilt from the model (`nurburgring-gp-2022-layout`, a 1.8 million triangle GLB) rather than decimated:
the game draws every triangle in ActionScript, so a level has to stay around 10,000 triangles. The model is used for
measurements (where the road, curbs, run-offs and barriers are, how high the ground is), the road geometry, curbs,
barriers, ground mesh, collision walls, heightmap and waypoints are generated.

```
blender -b --python tools/nurburgring/extract.py -- <model>.glb <dump>      # 1. GLB -> per-material raw arrays (Blender)
python tools/nurburgring/rasters.py   <dump> rasters.npz                    # 2. top-down class / height / barrier grids, 2 px per metre
python tools/nurburgring/centerline.py rasters.npz center.json              # 3. racing line (anchors.json picks the loop)
python tools/nurburgring/build.py rasters.npz center.json 1.dat 2.dat       # 4. the level (also writes outline.json)
python tools/patch.py                                                       # 5. PYracer_chaos.swf (loading picture uses outline.json)
```

`python tools/nurburgring/groundfit.py 2.dat` refits only the heightmap of an existing `2.dat` to its drawn triangles (cell types are
kept); `build.py` already does this, so it is only needed for a `2.dat` built before it did.

Steps 2-4 need numpy, scipy, scikit-image and Pillow (Blender's bundled Python works: `python -m pip install --target pylib scipy
scikit-image pillow`, then `PYTHONPATH=pylib`). `NURB_TEXTURES` points at the model's `textures` folder (the grass, sand, concrete
and asphalt pictures are taken from there, the road, curb and barrier tiles are drawn by `textures.py`).

## What the level contains

| file in `2.dat`  | made from |
|---|---|
| `terrain.map` | road ribbon (asphalt with edge lines), red/white curbs, barriers (tyre walls close to the road, red/white blocks elsewhere), Delaunay ground (grass / sand / asphalt / concrete by the model's surface type), 20 petrol drums |
| `collision.map` | one wall quad per barrier segment, wound so the normal faces the road (`RCollisionWall` only reacts to the front side) |
| `heightmap.hmp` | 400 x 400 cells, one plane per cell fitted to the *drawn* floor of `terrain.map` (`groundfit.py`); asphalt on the road, grass / sand run-off up to the barrier, OUT (14) 3 m beyond it |
| `path.dat` | ~100 waypoints, spacing follows the curvature; curve info 1 / 2 on the waypoint ~90 m before a sharp corner would make the policewoman point right / left, but all are 3 (nothing): turn notifications are off (`TURN_HINTS` in `build.py`) |
| `boundary.map`, `sea.map` | empty (the game needs the files) |
| `sky.obj`, `sky.jpg`, `minimap.png`, `01.png` | copied from `1.dat` |

Scale is 250 / 1.5 = 166.7 game units per metre (`K` in `build.py`): the course was first built at 250 (Pyongyang's road is ~3600 wide and its lap
1.56 M units; the Nürburgring lap at 250 was 1.29 M) and felt too big, so it was scaled down 1.5x. The committed `2.dat` was shrunk in place with
`python tools/nurburgring/rescale.py 2.dat out.dat 0.6666667` (the rasters are not kept); the road is 1.5x narrower too, the car keeps its size.
Game x = Blender x, game z = Blender y (north up, not mirrored), game y = height above the lowest point.

## Things learned about the level format (not obvious from the code)

* Materials are single sided: every triangle must be wound so that `cross(b - a, c - a)` points at the viewer (`build.orient`).
  Otherwise the ground is invisible from above and only some walls show.
* UVs outside 0..1 tile (PV3D fills with repeat on), so textures only need to be seamless; `v` is stored as `1 - v`.
* A cell's triangle list is what the game draws while the car is in that cell (the `pvs` list is only used for objects), so
  `build.cell_lists` puts every triangle within 110 m of the cell into its list. Keep a cell under ~2500 triangles.
* The car (and every prop the chaos effects put on the ground) stands on the heightmap, never on the drawn triangles, so the heightmap
  has to be made from the drawn floor itself. Made from the model's terrain it matched the road but not the coarse ground triangulation:
  on the run-off the car floated up to 3 m above the grass or sank 5 m into it. Fitted to the drawn floor it is within 0.26 m on the
  road and sand and 0.2 m on 99% of the grass (35 cells on one steep bank are off by up to 1 m: a cell has only one plane).
* The heightmap type decides everything about the surface: 2 asphalt, 4 grass, 6 sand, 14 OUT (the car is put back on the track).
* Collisions: three hits end the race (the game's "health"), so the barriers sit at least 4 m beyond the curbs.
* The landmark list (`info.txt`, photos of Pyongyang sights keyed by waypoint number) is emptied in place when the course is
  not Pyongyang (`Tracks.select`), because the game puts an object at `path[index]` for each entry.
