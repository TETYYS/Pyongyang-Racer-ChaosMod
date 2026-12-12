// The M150A1 (an M113 armoured carrier with a TOW launcher on the roof) and its TOW missile for the Ambush effect (ambush.js).
//
// chaos/assets/m150.json is made from the SketchUp model with tools/m150/bake.py (Blender: voxel remesh + decimation, flat colour per
// material, a fixed light baked into the colours; the running gear generated from the model's measured wheels and track links):
// `lods` (the vehicle: ~4000, ~2000, ~1000 triangles, nearest first: Papervision draws every triangle in AS3), `missile` (~130), `pal`,
// `muzzle` (the launch tube's front end, vehicle space), `nozzles` (the right flight-motor nozzle, missile space).
// Model space: x sideways, y up, front towards -z, 100 units a metre (the vehicle is ~460 long; the player's car ~300).
// Vehicle origin on the ground under the middle of the hull; missile origin in its middle, on its axis.
//
// The TOW's flight motor has two nozzles half-way along the body, one on each side, angled outwards: in flight it trails two flames,
// left and right (towFlames()).

const BASE = new URL("../assets/", import.meta.url);

export async function loadM150() {
  const r = await fetch(new URL("m150.json", BASE));
  if (!r.ok) throw new Error("m150.json: " + r.status);
  return r.json();
}

/**
 * The flight motor's two flames as one mesh in the missile's space (origin = the missile's middle, nose -z): a cone from each nozzle
 * (at x = +-nozzle[0], z = nozzle[2]) pointing back and out at `angle` from the axis, white-hot at the nozzle, then yellow, then orange
 * to the tip. One banded surface, not nested cones (the painter's sort hides an inner cone), and every triangle both ways round, so it
 * reads from any side. `len` / `r` in model units.
 */
export function towFlames(nozzle, { len = 70, r = 9, angle = 0.62 } = {}) {
  const verts = [], tris = [];
  const N = 6;
  // rings along the flame: [distance from the nozzle (share of len), radius (share of r), colour of the band from the previous ring]
  const rings = [[-0.07, 0.55, -1], [0, 1, 2], [0.3, 0.9, 2], [0.6, 0.62, 1]];
  const tri = (a, b, c, col) => tris.push(a, b, c, col, a, c, b, col);
  for (const side of [1, -1]) {
    const ox = nozzle[0] * side, oy = nozzle[1], oz = nozzle[2];
    const ax = Math.sin(angle) * side, az = Math.cos(angle);    // the flame's axis: back (+z) and out
    const wx = az, wz = -ax;                                     // across it, horizontally (and y = up)
    const ring = ([d, k]) => {
      const b = verts.length / 3;
      for (let i = 0; i < N; i++) {
        const a = (i / N) * 2 * Math.PI, c = Math.cos(a) * r * k, s = Math.sin(a) * r * k;
        verts.push(ox + ax * d * len + wx * c, oy + s, oz + az * d * len + wz * c);
      }
      return b;
    };
    const cap = verts.length / 3;
    verts.push(ox - ax * r * 0.6, oy, oz - az * r * 0.6);        // a blunt cap at the nozzle
    let prev = ring(rings[0]);
    for (let i = 0; i < N; i++) tri(cap, prev + i, prev + (i + 1) % N, 2);
    for (const rg of rings.slice(1)) {
      const cur = ring(rg);
      for (let i = 0; i < N; i++) {
        const j = (i + 1) % N;
        tri(prev + i, cur + i, cur + j, rg[2]);
        tri(prev + i, cur + j, prev + j, rg[2]);
      }
      prev = cur;
    }
    const tip = verts.length / 3;
    verts.push(ox + ax * len, oy, oz + az * len);
    for (let i = 0; i < N; i++) tri(prev + i, tip, prev + (i + 1) % N, 0);
  }
  return { verts, tris, pal: [0xff7a14, 0xffc83a, 0xfff6c8] };
}

/**
 * The vehicle as two boxes (hull and the launcher block on the roof): 24 triangles, for when it is so far away (a dozen pixels long) that
 * the 930-triangle level of detail looks no different. Colours are indices into the model's palette (pal); same space and size as the
 * model (`size`: { len, wid, h }, front towards -z). For spawnProp + setPropSingleSided: Papervision's front faces are wound clockwise seen
 * from outside, so every triangle is wound by its outward direction.
 */
export function farBox(size, colours = { side: 1, top: 0, end: 4, block: 4 }) {
  const verts = [], tris = [];
  const tri = (ia, ib, ic, col, out) => {
    const A = ia * 3, B = ib * 3, C = ic * 3;
    const ux = verts[B] - verts[A], uy = verts[B + 1] - verts[A + 1], uz = verts[B + 2] - verts[A + 2];
    const wx = verts[C] - verts[A], wy = verts[C + 1] - verts[A + 1], wz = verts[C + 2] - verts[A + 2];
    const n = [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx];
    if (n[0] * out[0] + n[1] * out[1] + n[2] * out[2] > 0) [ib, ic] = [ic, ib];
    tris.push(ia, ib, ic, col);
  };
  const box = (x0, x1, y0, y1, z0, z1, c) => {
    const b = verts.length / 3;
    for (const y of [y0, y1]) for (const z of [z0, z1]) for (const x of [x0, x1]) verts.push(x, y, z);
    // index = (y1 ? 4 : 0) + (z1 ? 2 : 0) + (x1 ? 1 : 0); faces +x, -x, top, +z, -z
    const f = (a, p, q, r, col, out) => { tri(b + a, b + p, b + q, col, out); tri(b + a, b + q, b + r, col, out); };
    f(1, 3, 7, 5, c[0], [1, 0, 0]); f(0, 2, 6, 4, c[0], [-1, 0, 0]); f(4, 5, 7, 6, c[1], [0, 1, 0]);
    f(2, 3, 7, 6, c[2], [0, 0, 1]); f(0, 1, 5, 4, c[2], [0, 0, -1]);
  };
  const { len, wid, h } = size;
  const hull = h * 0.62;
  box(-wid / 2, wid / 2, 15, hull, -len / 2, len / 2, [colours.side, colours.top, colours.end]);                       // hull
  box(-wid * 0.3, wid * 0.3, hull, h, -len * 0.3, len * 0.12, [colours.block, colours.top, colours.block]);             // launcher block
  return { verts, tris };
}

/** World position of a point (x, y, z) of a mesh placed at `at` ({x, y, z}) turned by yaw (radians, rotationY) then pitch (rotationX, + = nose up). */
export function toWorld(at, yaw, pitch, x, y, z) {
  // pitch about the model's x axis (nose -z goes up for pitch > 0), then yaw about y
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const y1 = y * cp - z * sp, z1 = y * sp + z * cp;
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  return { x: at.x + x * cy + z1 * sy, y: at.y + y1, z: at.z - x * sy + z1 * cy };
}
