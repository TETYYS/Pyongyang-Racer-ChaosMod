// Procedural double-decker bus mesh for the UK import effect.
//
// Returns flat arrays that chaosmod.CarPhysics.applyBody() turns into Papervision3D
// geometry (see tools/carphysics.py):
//   verts   [x, y, z, ...]
//   tris    [a, b, c, colourIndex, ...]
//   palette [0xRRGGBB, ...]
//   wheels  [frontX, frontY, frontZ, backX, backY, backZ, wheelScale, cameraBack, cameraUp]
//
// Car space: x = sideways, y = up (0 = road), z = forward (+z is the nose).
//
// The body is one convex box. The renderer sorts triangles painter-style, which only
// works without overlaps, so everything (windows, lamps, stripes) is a coloured cell
// of the wall itself rather than a separate box stuck on top of it.

// The chase camera hangs 200 behind the car's origin and 200 above the road, so a bus as
// long and tall as it is wide would swallow it. The body is therefore a bit smaller than a
// real bus and sits forward of the origin (rear 140 behind it, nose 200 ahead).
const HALF_W = 64;       // half width
const Z_BACK = -140;     // rear end
const Z_FRONT = 200;     // nose
const Y = [30, 35, 55, 82, 92, 100, 110, 148, 162, 170];    // horizontal band edges, bottom to top

const COLOR = {
  red: 0xc8102e, darkRed: 0x8e0b20, cream: 0xf1e5c8, glass: 0x4f6d86, glassHi: 0x6a8aa3,
  black: 0x141414, grey: 0x2b2b2b, amber: 0xffc21a, lamp: 0xfff1b8, tail: 0xff3b30,
  roof: 0xd2cab6, plate: 0xeeeeee,
};

// Fake lighting: the game's materials are unlit, so shade each wall by its direction.
const SHADE = { px: 1.0, nx: 0.88, py: 1.12, pz: 0.94, nz: 0.8, ny: 0.5 };

// Set to true if the bus renders inside-out (the winding convention of the renderer).
const FLIP_WINDING = true;

// Side walls: pillars (red) between window bays. Cells along z, each with its colour kind.
function sideBays() {
  const cells = [];
  let z = Z_BACK;
  const add = (len, pillar) => { cells.push({ z0: z, z1: z + len, pillar }); z += len; };
  add(8, true);
  for (let i = 0; i < 6; i++) { add(42, false); add(8, true); }
  add(Z_FRONT - z, true);
  return cells;
}

export function buildBus() {
  const verts = [];
  const tris = [];
  const palette = [];
  const paletteIndex = new Map();

  const colour = (name, shade) => {
    const base = COLOR[name];
    const k = (n) => Math.min(255, Math.round(n * shade));
    const rgb = (k((base >> 16) & 255) << 16) | (k((base >> 8) & 255) << 8) | k(base & 255);
    if (!paletteIndex.has(rgb)) { paletteIndex.set(rgb, palette.length); palette.push(rgb); }
    return paletteIndex.get(rgb);
  };

  // One flat rectangle. `outward` is the wall's outward normal (a unit axis vector);
  // the winding is picked so the front side faces that way.
  const quad = (p0, p1, p2, p3, outward, col) => {
    const a = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
    const b = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]];
    const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const facing = n[0] * outward[0] + n[1] * outward[1] + n[2] * outward[2] > 0;
    const ps = facing !== FLIP_WINDING ? [p0, p1, p2, p3] : [p0, p3, p2, p1];
    const base = verts.length / 3;
    for (const p of ps) verts.push(p[0], p[1], p[2]);
    tris.push(base, base + 1, base + 2, col, base, base + 2, base + 3, col);
  };

  // A wall made of a grid of cells. axis: which coordinate is fixed ("x", "y" or "z"),
  // u/v: the two other axes in this order (x,y,z), us/vs: their edges. cell(i, j) -> colour name.
  // Neighbouring cells of one colour along u are merged into a single rectangle.
  const wall = (axis, value, sign, us, vs, cell) => {
    const outward = axis === "x" ? [sign, 0, 0] : axis === "y" ? [0, sign, 0] : [0, 0, sign];
    const shade = SHADE[(sign > 0 ? "p" : "n") + axis];
    const point = (u, v) => axis === "x" ? [value, v, u] : axis === "y" ? [u, value, v] : [u, v, value];
    for (let j = 0; j < vs.length - 1; j++) {
      let i = 0;
      while (i < us.length - 1) {
        const name = cell(i, j);
        let k = i + 1;
        while (k < us.length - 1 && cell(k, j) === name) k++;
        quad(point(us[i], vs[j]), point(us[k], vs[j]), point(us[k], vs[j + 1]), point(us[i], vs[j + 1]),
          outward, colour(name, shade));
        i = k;
      }
    }
  };

  // ---- side walls (u = z, v = y) -------------------------------------------------------------
  const bays = sideBays();
  const zEdges = [bays[0].z0, ...bays.map((b) => b.z1)];
  const sideCell = (i, j) => {
    switch (j) {
      case 0: return "black";
      case 1: return "red";
      case 2: case 6: return bays[i].pillar ? "red" : (j === 2 ? "glass" : "glassHi");
      case 3: case 5: return "red";
      case 4: return "cream";
      case 7: return "red";
      default: return "darkRed";
    }
  };
  wall("x", HALF_W, 1, zEdges, Y, sideCell);
  wall("x", -HALF_W, -1, zEdges, Y, sideCell);

  // ---- front and back (u = x, v = y) ---------------------------------------------------------
  const xEdges = [-HALF_W, -56, -43, -30, 30, 43, 56, HALF_W];
  const inner = (i) => i >= 1 && i <= 5;
  wall("z", Z_FRONT, 1, xEdges, Y, (i, j) => {
    switch (j) {
      case 0: return "black";
      case 1: return i === 1 || i === 5 ? "lamp" : i === 3 ? "grey" : "red";
      case 2: return inner(i) ? "glass" : "red";
      case 3: case 5: return "red";
      case 4: return "cream";
      case 6: return inner(i) ? "glassHi" : "red";
      case 7: return i >= 2 && i <= 4 ? "amber" : "red";   // destination board
      default: return "darkRed";
    }
  });
  wall("z", Z_BACK, -1, xEdges, Y, (i, j) => {
    switch (j) {
      case 0: return "black";
      case 1: return i === 1 || i === 5 ? "tail" : i === 3 ? "plate" : "red";
      case 4: return "cream";
      case 6: return inner(i) ? "glassHi" : "red";
      case 8: return "darkRed";
      default: return "red";
    }
  });

  // ---- roof (u = x, v = z) ---------------------------------------------------------------------
  wall("y", Y[Y.length - 1], 1, [-HALF_W, -54, 54, HALF_W], [Z_BACK, Z_BACK + 16, Z_FRONT - 16, Z_FRONT],
    (i, j) => (i === 1 && j === 1 ? "roof" : "darkRed"));

  // ---- chassis: a dark box under the floor so you can't see through the bus -------------------
  const CH = { w: 56, z0: Z_BACK + 18, z1: Z_FRONT - 18, y0: 12, y1: Y[0] };
  const chX = [CH.z0, CH.z1];
  wall("x", CH.w, 1, chX, [CH.y0, CH.y1], () => "black");
  wall("x", -CH.w, -1, chX, [CH.y0, CH.y1], () => "black");
  wall("z", CH.z1, 1, [-CH.w, CH.w], [CH.y0, CH.y1], () => "black");
  wall("z", CH.z0, -1, [-CH.w, CH.w], [CH.y0, CH.y1], () => "black");

  // Stock wheels (radius 24): resizing a wheel mesh at runtime leaves it crooked, see carphysics.py.
  const wheelScale = 1;
  const wheelY = 24;
  const wheels = [58, wheelY, 120, 58, wheelY, -105, wheelScale, 170, 70];   // + camera back / up
  return { verts, tris, palette, wheels };
}
