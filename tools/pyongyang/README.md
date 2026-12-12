# Pyongyang track editor

Edit the two things in `1.dat` that decide where the road is:

* **the mask**: the heightmap's cell types (`heightmap.hmp`, 600 x 600 cells of ~807 x 987 units). Type 2 = road, 14 = OUT. When the
  car's cell is OUT the game puts it back on the track; the chaos effects read the same map to find the road (electric poles, ...).
* **the waypoints**: `path.dat`, 114 points in a closed loop, the centreline the game, traffic and the effects measure from.

```
python tools/pyongyang/trackedit.py export     # -> track-editor.html (open it in a browser), pyongyang-mask.png, pyongyang-path.json
   ... edit, press "Download mask + path" ...
python tools/pyongyang/trackedit.py apply      # takes the newest pyongyang-mask*.png / pyongyang-path*.json from the cwd, here or ~/Downloads
git checkout 1.dat                             # to undo
```

`export` and `apply` are pure Python (no numpy). `export` puts the unedited starting `pyongyang-mask.png` / `pyongyang-path.json` in
`original/`, which `apply` never reads (so they can't be mistaken for your saved edit); `apply` prints which files it used and when they were
saved, and warns if the mask is identical to the unedited one. Generated files (`track-editor.html`, the two `pyongyang-*` files) are derived from `1.dat`.

## Finer cells

The grid size is a field in the level file, so the mask can be cut up finer: `export --split 1800` edits on 1800 x 1800 cells (269 x 329
units instead of 807 x 987); `apply` writes whatever size the mask PNG has (`--max-split`, default 2000, is a safety limit). A cell that
keeps its value keeps the height plane of the old cell it lies in, so heights don't change. Measured in the real game (headless Edge, custom
Ruffle): race load time 7.7 s at 600, 1200, 1800 and 2400 cells per side alike; browser memory +79 MB at 1200 and +143 MB at 2400 (of ~1.2 GB).
The per-frame cost is nil (one array lookup either way). Poles and the other effects read the same grid, so they follow the finer edge.

## Editor

Left drag paints (Brush / Line / Rectangle; `X` or holding `Alt` erases; Line: drag from start to end, `Shift` snaps to 0/45/90 degrees,
`Esc` cancels, the line paints every cell it passes through, widened by the brush size, and the preview shows exactly the cells that will change; while the button is down a thin exact line (not snapped to the grid, with its length and angle) is drawn between your two points
on top of the blocks, to check whether the road edge you trace is straight; it disappears on release), right / middle drag or `Space` + drag pans, wheel zooms.
Waypoints tool: drag a point, double-click a line to insert one, `Del` removes it (the 11 landmark points of `info.txt` can only move).
Layers: the drawn map, the mask, *my changes* (cyan = added, magenta = removed), a check that marks reset-zone cells within N units of the
centreline, and a **pole preview**: a port of `poleLats()` from `chaos/effects/electric-vehicle.js` run on your mask (yellow = fine, red = on
a road cell, x = pole left out). Edits are autosaved in the browser. The mask PNG can also be painted in an image editor: white = road,
black = OUT, north up, 1 pixel per cell (an image 2, 3, 4... times larger works too); "Reference PNG" exports the drawn map at 4 px per
cell to paint over, and "Open file..." loads a mask PNG or a path JSON back.

## What `apply` does

* Cells that become road get a plane fitted to the drawn floor (`terrain.map` asphalt + grass), so the car doesn't float or sink; cells that
  become OUT keep their plane. Untouched cells are left byte for byte as they were.
* Inserted waypoints get a height halfway between their neighbours (the stored heights are not used for much; they are not the road height).
* `info.txt` landmark numbers are waypoint numbers; if waypoints were inserted before them they are renumbered, and then
  `python tools/patch.py` has to be run again (it bakes the numbers into `PYracer_chaos.swf` for the track switch).
* `--dry-run` writes nothing, `--out file.dat` writes somewhere else (and leaves `info.txt` alone).

## The policewoman's notices ("turn left", "go straight")

They come from the waypoints' curve info (`tools/guides.py`, part of `tools/patch.py`): the car passes a waypoint with 1 / 2 / 5 and she
says turn right / turn left / go straight; she stays up until the car passes the first following waypoint that is not 4 (the editor shows
the notice on the selected waypoint, and a waypoint that carries one can't be deleted, only moved). Waypoints you insert inside a notice's
stretch get 4 automatically (`apply`), so a notice keeps its length in distance however many waypoints you add. The original game
hard-coded "go straight" to the waypoint numbers 5, 29, 36 and 54 and took every notice down at the next waypoint, which is why they came
at the wrong places, and short, once the waypoints changed; a 1.dat edited before this needs `python tools/pyongyang/trackedit.py hints`
once (it uses the path JSON `apply` used and the unedited 1.dat from git), then `python tools/patch.py`.

## Facts worth knowing

* The road and grass triangles are drawn with the game's own pictures (embedded in the editor page). The road picture is a strip: asphalt
  with lane lines in the middle, grass verges and checkered curbs on both sides, so the triangles are much wider (~±2300 from the
  centreline) than the road itself (±1350, lane edges at ±440 / ±880). The mask should follow the asphalt in the picture, not the triangles.
* `1.dat` ships with 807 x 987 unit cells against a 2700 wide road, so its mask edge is jagged by nature; use `--split` (above) for more
  accuracy. The editor's brush is in cells, so use a bigger brush on a finer grid.
