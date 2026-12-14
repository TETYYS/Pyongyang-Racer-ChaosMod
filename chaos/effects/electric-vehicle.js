// Chinese import - your car turns electric: it gets the yellow paint of the game's yellow SUV, a bit more
// top speed and much stronger acceleration. Electric poles stand along both sides of the road, and driving in the
// outermost lane on either side (next to the road edge, where the game puts you back on the track) charges the
// battery, which is the car's fuel tank: the same oil gauge, filled up continuously instead of by barrels.
//
// * Body: the "texture" is the map's own yellow SUV (terrain material 6, the one Heavy Traffic uses). Its mesh
//   from traffic-cars.js (turned round so the nose is +z, like the player's car space) replaces the player's
//   body with chaosmod.CarPhysics.applyBodyTexPlayer() (tools/carphysics.py); restoreBodyPlayer() puts the
//   original back. The SUV has its wheels baked in, so the game's own wheels are hidden while it is on. The
//   car's speed is never touched, so it keeps rolling at the speed it had.
// * Values (re-applied to a new car after a restart, like Hyper Speed and the bus): top speed x1.12 and
//   engine acceleration x2.5, so the cap is reached in well under a second instead of 2.5 s. The physics layer's grip
//   speed is raised with the cap, so the electric car handles like the normal one at its own top speed.
// * Poles: flat-coloured props (spawnProp) on a fixed lattice along the track's waypoint path (every
//   POLE_SPACING units, both sides), worked out when they come into range ahead and forgotten when well behind. The path
//   only roughly follows the road at turns, so each pole's sideways spot is checked against the terrain map and
//   moved onto the actual verge (or left out) where a fixed offset would put it on the asphalt (poleLats()).
//   A pole only has a mesh while it can be seen (cullPoles(): every drawn triangle costs frame time): the full pole within NEAR_DIST,
//   a simple one (shaft, arm, charger box) farther out, none behind the car or off to the side beyond the picture. Meshes are drawn
//   single-sided and pooled (built once, hidden and reused), so driving along does not build meshes all the time.
// * Charging: the car's sideways position relative to the path is measured every frame. Beyond OUTER_RIGHT or
//   OUTER_LEFT (player's right / left, the outer lane of each carriageway) the fuel goes up CHARGE_PER_SECOND per
//   second. Skipped while the game is putting the car back on the track (isCarOut).
// * Energy use: the game takes 1 fuel per tick (12/s) while the throttle or brake is held; the electric car takes
//   EXTRA_DRAIN_PER_SECOND more on top (2.5x in all). Not while it is charging or in the test arena.
// * Fuel barrels: the patched game counts collected barrels (chaosmod.CarPhysics::oilPickups, a hook on
//   RGameClient.addOil). Collecting one while the effect is on crashes the car like a pot hole does (shared code in
//   chaos/wheel-crash.js): a wheel flies off, the car grinds to a halt and is put back on the track 1.2 s later. At
//   the pickup the barrel's own +300 is cancelled: the tank is set to what it held just before, minus
//   BARREL_ENERGY_LOSS (10%) of its capacity.
//   The SUV's wheels are part of its mesh, so the lost wheel's faces are left out of the body until the car is repaired.
// * HUD: the barrel picture on the fuel gauge is swapped for a lightning bolt (chaosmod.CarPhysics.setOilIcon, see game.setOilIcon),
//   re-applied every ICON_MS since the game rebuilds the gauge now and then; the barrel comes back when the effect ends.
// * Charging effect: while charging, flickering lightning bolts (a few flat-coloured props made at the start, moved and
//   shown / hidden every ~70 ms) crackle around the car.

import CARS from "./traffic-cars.js";
import { readPath } from "../track.js";
import { WheelCrash, WHEEL_NAMES } from "../wheel-crash.js";
import { ensureAtlases, uploadAtlas, materialOf } from "./traffic-textures.js";

const PHYS = "chaosmod.CarPhysics";
const YELLOW_MAT = 6;                         // terrain material: the yellow SUV atlas (Pyongyang's map only)
const YELLOW_FILE = "suv_yellow.png";         // the same picture as a file, uploaded as a material on the other courses
const EV = {
  maxVel: 1.12,        // x top speed cap
  accel: 2.5,          // x engine acceleration
  turn: 1,             // x steering rate
};
// applyBody's wheel offsets (unused, the wheels are hidden) + how far the chase camera is pulled back / raised
const WHEELS = [55, 22, 100, 55, 22, -95, 1, 90, 70];

// Road geometry, as sideways offsets from the path (+ = player's left), see heavy-traffic.js / military-checkpoint.js.
const OUTER_RIGHT = -880;                     // beyond this (more right) is the outermost right-hand lane
const OUTER_LEFT = 860;                       // beyond this (more left) is the outermost left-hand lane
const POLE_LAT_RIGHT = -1560, POLE_LAT_LEFT = 1420;   // poles stand on the verges
const EXTRA_DRAIN_PER_SECOND = 18;            // on top of the game's own 12/s while accelerating or braking
const BARREL_ENERGY_LOSS = 0.10;              // share of the tank's capacity lost after a barrel crash
const ICON_MS = 250;                          // how often the HUD's lightning-bolt icon is re-applied (setOilIcon)
const CHARGE_PER_SECOND = 150;               // fuel units per second (a barrel gives 300; the tank holds 1000)

// The waypoint path is coarse (~13000 between waypoints, sharp turns are a single 60-70 degree vertex) and the road
// cuts the corners, so near a turn a fixed offset from the path can land on the road. Each pole is checked against
// the terrain map (RTerrain.GetTerrainType, cells ~800 x 990) along the cross-section through it, see poleLats().
const ROAD_TYPES = new Set([1, 2, 3, 5, 6]);  // Const.RTerrainType: start line, asphalt, oil, boost, sand
const SCAN_STEP = 200, SCAN_MAX = 5200;       // cross-section samples, sideways from the path
const EDGE_SLACK = 750;                       // on straights the last road sample is mostly within 600 of the nominal spot
const EDGE_GAP = 150;                         // a moved pole stands this far past the last road sample
const EDGE_INSIDE = 500;                      // road ending this much short of the nominal spot: pull the pole in

const POLE_SPACING = 2400;                    // along the path (stretched a little so the loop closes evenly)
const AHEAD = 22000, BEHIND = 4000;           // poles exist this far ahead of / behind the car along the path
const SYNC_MS = 200;                          // how often the set of poles is brought up to date
const MAX_NEW_PER_SYNC = 2;                   // pole stations worked out per sync (cheap: a terrain scan and a height, no mesh)
const POLE_H = 560;
// Every drawn triangle costs ~8 us of frame time (see memory: pv3d-render-cost), so a pole only exists as a mesh while it can be seen:
const CULL_MS = 100;                          // how often the poles' visibility is brought up to date
const NEAR_DIST = 6000;                       // nearer than this the full pole (88 triangles), farther the simple one (36)
const NEAR_HYST = 600;                        // (a pole swaps back only this much inside the limit, so it doesn't flicker between the two)
const CULL_BEHIND = -700;                     // a pole further behind the car than this is behind the chase camera
const CULL_SLOPE = 2.2, CULL_SIDE = 2100;     // seen from the car, a pole is out of view beyond |sideways| = ahead * SLOPE + SIDE (66 degrees: wider than
                                              // the picture, as the chase camera lags the car's heading in a drift; plus the poles' distance from the road)
const MAX_MESH_PER_PASS = 2;                  // meshes made per pass (building one takes a few ms), nearest poles first; the rest follow next pass

const rad2deg = 180 / Math.PI;

// ---- pole model -----------------------------------------------------------------------------------------------
// Model space: x = sideways, y = up, z = along the road. Fake lighting by wall direction (the game's materials are unlit).
const PALETTE = [
  0x8a6a45, 0x6e5336, 0x9d7b52,       // 0-2 wood: lit side, shaded side, top
  0xcfd8dc, 0x90a4ae,                 // 3-4 insulator
  0x1f5d3a, 0x174a2e, 0x2a7a4d,       // 5-7 charger box: side, shaded, top
  0xffd21a, 0x1c1c1c,                 // 8 bolt, 9 dark
  0x58d68d,                           // 10 lamp
];

/**
 * The pole as a mesh for spawnProp. Drawn SINGLE-SIDED (game.setPropSingleSided: the faces that point away are not drawn at all, which
 * halves the triangles that are drawn): Papervision's front faces are wound clockwise seen from outside, so every triangle is wound by
 * its outward direction (`out`). `far` = the simple version for distance (shaft, cross arm and charger box: what can still be seen from
 * 6000+ units; the insulators, lamp band and bolt are a pixel or two there): 36 triangles instead of 88.
 */
function buildPole(far = false) {
  const verts = [], tris = [];
  const tri = (ia, ib, ic, col, out) => {
    const A = ia * 3, B = ib * 3, C = ic * 3;
    const ux = verts[B] - verts[A], uy = verts[B + 1] - verts[A + 1], uz = verts[B + 2] - verts[A + 2];
    const wx = verts[C] - verts[A], wy = verts[C + 1] - verts[A + 1], wz = verts[C + 2] - verts[A + 2];
    const n = [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx];
    if (n[0] * out[0] + n[1] * out[1] + n[2] * out[2] > 0) [ib, ic] = [ic, ib];      // counter-clockwise from outside = a back face here
    tris.push(ia, ib, ic, col);
  };
  // box from x0..x1, y0..y1, z0..z1; colours for [+x, -x, top, +z, -z]
  const box = (x0, x1, y0, y1, z0, z1, c) => {
    const b = verts.length / 3;
    for (const y of [y0, y1]) for (const z of [z0, z1]) for (const x of [x0, x1]) verts.push(x, y, z);
    // index = (y1 ? 4 : 0) + (z1 ? 2 : 0) + (x1 ? 1 : 0)
    const f = (a, p, q, r, col, out) => { tri(b + a, b + p, b + q, col, out); tri(b + a, b + q, b + r, col, out); };
    f(1, 3, 7, 5, c[0], [1, 0, 0]);      // +x
    f(0, 2, 6, 4, c[1], [-1, 0, 0]);     // -x
    f(4, 5, 7, 6, c[2], [0, 1, 0]);      // top
    f(2, 3, 7, 6, c[3], [0, 0, 1]);      // +z
    f(0, 1, 5, 4, c[4], [0, 0, -1]);     // -z
  };
  box(-14, 14, 0, POLE_H, -14, 14, [0, 1, 2, 0, 1]);                         // shaft
  box(-95, 95, POLE_H - 90, POLE_H - 68, -9, 9, [0, 1, 2, 0, 1]);            // cross arm
  if (!far) for (const x of [-80, 0, 80]) box(x - 7, x + 7, POLE_H - 68, POLE_H - 30, -7, 7, [3, 4, 3, 3, 4]);   // insulators
  box(-34, 34, 150, 340, -26, 26, [5, 6, 7, 5, 6]);                          // charger box on the shaft
  if (far) return { verts, tris };
  box(-36, 36, 322, 340, -28, 28, [10, 10, 10, 10, 10]);                     // green lamp band under the top
  // lightning bolt on both road-facing sides of the box: two triangles (z, y) zig-zag
  for (const x of [-37, 37]) {
    const b = verts.length / 3;
    const pts = [[-8, 306], [16, 306], [2, 236], [-16, 244], [12, 244], [-6, 168]];
    for (const [z, y] of pts) verts.push(x, y, z);
    tri(b, b + 1, b + 2, 8, [x, 0, 0]);
    tri(b + 3, b + 4, b + 5, 8, [x, 0, 0]);
  }
  return { verts, tris };
}

// ---- charging aura ----------------------------------------------------------------------------------------------
const BOLT_VARIANTS = 6, BOLTS_SHOWN = 4, BOLT_FLICKER_MS = 70;
const BOLT_PALETTE = [0xffffff, 0x7de8ff, 0xffe94d];

/** A zig-zag ribbon bolt, drawn in two crossed planes so it is visible from every side. Origin at its foot. */
function buildBolt(height) {
  const verts = [], tris = [];
  const N = 6, W = 4;
  for (const plane of [0, 1]) {
    const pts = [];
    for (let i = 0; i <= N; i++) pts.push([i === 0 || i === N ? 0 : (Math.random() * 2 - 1) * 22, (i / N) * height]);
    for (let i = 0; i < N; i++) {
      const [a, ya] = pts[i], [b, yb] = pts[i + 1];
      const base = verts.length / 3;
      const v = (o, y) => (plane ? verts.push(0, y, o) : verts.push(o, y, 0));
      v(a - W, ya); v(a + W, ya); v(b + W, yb); v(b - W, yb);
      const col = (i + plane) % 3;
      tris.push(base, base + 1, base + 2, col, base, base + 2, base + 3, col);
    }
  }
  return { verts, tris };
}

function ensureBolts(ctx) {
  const { game, state } = ctx;
  if (state.bolts) return;
  state.bolts = [];
  for (let i = 0; i < BOLT_VARIANTS; i++) {
    const m = buildBolt(60 + Math.random() * 70);
    const n = game.spawnProp(m.verts, m.tris, BOLT_PALETTE);
    if (n >= 0) {
      state.bolts.push(n);
      ctx.bridge.set(`${PHYS}::props.${n}.visible`, false);
    }
  }
}

function showBolts(ctx, charging, dtMs) {
  const { bridge, game, state } = ctx;
  if (!state.bolts) return;
  state.boltAcc = (state.boltAcc ?? BOLT_FLICKER_MS) + dtMs;
  if (charging && state.boltAcc < BOLT_FLICKER_MS) return;
  state.boltAcc = 0;
  for (const n of state.bolts) bridge.set(`${PHYS}::props.${n}.visible`, false);
  if (!charging) return;
  const cx = bridge.num(game.player("currState.loc.x"), 0);
  const cy = bridge.num(game.player("currState.loc.y"), 0);
  const cz = bridge.num(game.player("currState.loc.z"), 0);
  const pool = state.bolts.slice();
  for (let k = 0; k < BOLTS_SHOWN && pool.length; k++) {
    const n = pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
    const a = Math.random() * Math.PI * 2, r = 65 + Math.random() * 45;
    const m = `${PHYS}::props.${n}`;
    bridge.set(`${m}.x`, cx + Math.cos(a) * r);
    bridge.set(`${m}.y`, cy + 5 + Math.random() * 30);
    bridge.set(`${m}.z`, cz + Math.sin(a) * r);
    bridge.set(`${m}.rotationY`, Math.random() * 360);
    bridge.set(`${m}.visible`, true);
  }
}

// ---- track lattice --------------------------------------------------------------------------------------------
/** Cumulative length along the path (it is closed: the first and last waypoints are the same spot). */
function buildRoute(path) {
  const L = [0];
  for (let i = 1; i < path.length; i++) L.push(L[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
  const total = L[L.length - 1];
  const count = Math.max(1, Math.round(total / POLE_SPACING));
  return { path, L, total, count, spacing: total / count, lats: new Map() };   // lats: pole offsets per k, poleLats()
}

/** Point and unit direction (path order) at arc length s along the loop. */
function frameAtS(route, s) {
  const { path, L, total } = route;
  s = ((s % total) + total) % total;
  let lo = 0, hi = L.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (L[mid] <= s) lo = mid; else hi = mid;
  }
  const a = path[lo], b = path[lo + 1];
  const seg = L[lo + 1] - L[lo] || 1;
  const t = (s - L[lo]) / seg;
  const sx = (b[0] - a[0]) / seg, sz = (b[1] - a[1]) / seg;
  return { x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t, sx, sz };
}

/**
 * Where the player is relative to the path: arc length s, sideways offset `lat` (+ = the player's left, whichever way
 * it is driving) and `dir` (+1 / -1: the way along the path the car faces).
 */
function playerOnRoute(route, p) {
  const { path, L } = route;
  const n = path.length;
  let bi = 0, best = Infinity;
  for (let i = 0; i < n; i++) {
    const dx = path[i][0] - p.x, dz = path[i][1] - p.z;
    const d = dx * dx + dz * dz;
    if (d < best) { best = d; bi = i; }
  }
  const segs = bi === 0 ? [n - 2, 0] : bi === n - 1 ? [n - 2, 0] : [bi - 1, bi];
  let res = null, bestD = Infinity;
  for (const i of segs) {
    const a = path[i], b = path[i + 1];
    const ex = b[0] - a[0], ez = b[1] - a[1];
    const len2 = ex * ex + ez * ez || 1;
    const t = Math.max(0, Math.min(1, ((p.x - a[0]) * ex + (p.z - a[1]) * ez) / len2));
    const fx = a[0] + ex * t, fz = a[1] + ez * t;
    const dx = p.x - fx, dz = p.z - fz;
    const d = dx * dx + dz * dz;
    if (d < bestD) {
      bestD = d;
      const len = Math.sqrt(len2), sx = ex / len, sz = ez / len;
      const dir = (p.hx * sx + p.hz * sz) < 0 ? -1 : 1;
      res = { s: L[i] + t * len, lat: dir * (-dx * sz + dz * sx), dir };
    }
  }
  return res;
}

// ---- car --------------------------------------------------------------------------------------------------------
let suvBody = null;
/** The yellow SUV turned round (nose +z), as flat arrays for applyBodyTexPlayer. */
function suvArrays() {
  if (!suvBody) {
    const c = CARS.suv;
    const v = c.v.slice();
    for (let i = 0; i < v.length; i += 3) { v[i] = -v[i]; v[i + 2] = -v[i + 2]; }   // half turn about y: nose -z -> +z
    suvBody = { v, uv: c.uv, t: c.t };
  }
  return suvBody;
}

// The wheel faces of the SUV mesh (four triangles each, indices into the face list) per wheel of the player's car.
// The mesh is turned half a turn, so the original's left/rear wheels are the car's right/back ones.
const WHEEL_TRIS = [[86, 89], [78, 81], [82, 85], [74, 77]];   // 0 front left, 1 front right, 2 back left, 3 back right

/** Builds the electric body (without one wheel when `lost` is 0-3) on the player's car. Returns true if it worked. */
function setBody(ctx, lost = null) {
  const m = suvArrays();
  // only Pyongyang's map has the atlas as a terrain material; elsewhere material 6 is something else (all yellow)
  const own = ctx.state.ownMat ? materialOf(YELLOW_FILE) : -1;   // makeTrafficMat number; applyBodyTex wants 1000 + n for those
  if (ctx.state.ownMat && own < 0) return false;
  const mat = ctx.state.ownMat ? 1000 + own : YELLOW_MAT;
  let t = m.t;
  if (lost != null) {
    const [a, b] = WHEEL_TRIS[lost];
    t = m.t.slice(0, a * 3).concat(m.t.slice((b + 1) * 3));
  }
  return ctx.bridge.call(`${PHYS}::applyBodyTexPlayer`, [m.v, m.uv, t, mat, WHEELS]) === true;
}

function applyCar(ctx) {
  const { bridge, game, state } = ctx;
  if (bridge.get(game.player("chaosPhys.bodyOn")) === true) return;
  if (bridge.num(game.player("m_MaxVel"), 0) <= 0) return;   // no car yet
  if (state.ownMat && materialOf(YELLOW_FILE) < 0) return;    // picture not in the game yet (uploaded from tick())
  const ok = setBody(ctx, state.crash?.broken?.wheel ?? null);
  if (!ok) {
    if (!state.warned) ctx.log?.("electric body failed: " + game.getPhysics("lastError"));
    state.warned = true;
    return;
  }
  const base = {
    maxVel: bridge.num(game.player("m_MaxVel")),
    accel: bridge.num(game.player("m_Accel")),
    turn: bridge.num(game.player("m_TurnFact")),
  };
  state.base = base;
  bridge.set(game.player("m_MaxVel"), base.maxVel * EV.maxVel);
  bridge.set(game.player("m_Accel"), base.accel * EV.accel);
  bridge.set(game.player("m_TurnFact"), base.turn * EV.turn);
  // grip is worked out from the top speed: raise it with the cap so the car doesn't slide at its own top speed
  if (bridge.get(game.player("chaosPhys")) != null) {
    bridge.set(game.player("chaosPhys.baseMaxVel"), base.maxVel * EV.maxVel);
    bridge.set(game.player("chaosPhys.prevCap"), base.maxVel * EV.maxVel);
  }
}

function setCharging(ctx, on) {
  if (on === ctx.state.charging) return;
  ctx.state.charging = on;
  ctx.engine.dispatchEvent(new CustomEvent("charging", { detail: { on } }));
}

function setWheels(game, visible) {
  for (let i = 0; i < 4; i++) game.setWheelVisible(i, visible);
}

// ---- poles ------------------------------------------------------------------------------------------------------
/**
 * Sideways offsets [right, left] for the poles in a frame, each null where no pole should stand. The cross-section
 * through the frame is sampled on the terrain map and the road strip the path runs on (the run of road samples at,
 * or nearest to, the path line) found. A pole keeps its nominal spot while the strip's edge on its side is about
 * where it is on a straight; where the road has moved (a cut corner) it goes just past the strip's edge; where the
 * strip runs off the end of the scan (the cross-section runs along a road: the inside of a turn, a junction) or the
 * spot is on another road, there is none.
 */
function poleLats(ctx, fr) {
  const { bridge, game } = ctx;
  const T = game.client("m_Terrain.GetTerrainType");
  const n = Math.round(SCAN_MAX / SCAN_STEP);
  const road = [];                            // index i is offset (i - n) * SCAN_STEP
  for (let i = -n; i <= n; i++) {
    const l = i * SCAN_STEP;
    road.push(ROAD_TYPES.has(bridge.call(T, [fr.x - fr.sz * l, fr.z + fr.sx * l])));
  }
  let c = -1;
  for (let d = 0; d <= n && c < 0; d++) c = road[n - d] ? n - d : road[n + d] ? n + d : -1;
  if (c < 0) return [POLE_LAT_RIGHT, POLE_LAT_LEFT];   // no road along the cross-section at all: leave as is
  let a = c, b = c;
  while (a > 0 && road[a - 1]) a--;
  while (b < road.length - 1 && road[b + 1]) b++;
  const onOtherRoad = (lat) => {
    const i = Math.max(0, Math.min(road.length - 1, n + Math.round(lat / SCAN_STEP)));
    return (i < a || i > b) && road[i];
  };
  const place = (nominal, edgeIdx, atEnd) => {
    if (atEnd) return null;
    const sign = Math.sign(nominal);
    const edge = (edgeIdx - n) * SCAN_STEP;   // last road sample on this side
    const past = sign * (edge - nominal);     // how far the road reaches past the nominal spot
    if (past > EDGE_SLACK) return edge + sign * EDGE_GAP;
    if (past < -EDGE_INSIDE) return edge + sign * EDGE_INSIDE;
    if (onOtherRoad(nominal)) return null;    // the strip ends short of the nominal spot, which is on another road
    return nominal;
  };
  return [place(POLE_LAT_RIGHT, a, a === 0), place(POLE_LAT_LEFT, b, b === road.length - 1)];
}

/**
 * A pole station (both sides of the road at path position k): where its poles stand. No mesh is made here; cullPoles() gives a pole a mesh
 * while it is in view and takes it away again when it is not (the meshes are pooled, see takeMesh()).
 */
function makeStation(ctx, route, k) {
  const { bridge, game, state } = ctx;
  const fr = frameAtS(route, k * route.spacing);
  const poles = [];
  let lats = route.lats.get(k);
  if (!lats) route.lats.set(k, (lats = poleLats(ctx, fr)));
  for (const lat of lats) {
    if (lat == null) continue;
    const x = fr.x - fr.sz * lat, z = fr.z + fr.sx * lat;
    const y = bridge.call(game.client("m_Terrain.GetHeightInfo"), [x, z]);
    if (typeof y !== "number") continue;      // off the map
    poles.push({ x, y, z, rot: Math.atan2(-fr.sx, -fr.sz) * rad2deg, mode: null, mesh: -1 });
  }
  state.poles.set(k, poles);
}

const setVisible = (ctx, n, on) => ctx.bridge.set(`${PHYS}::props.${n}.visible`, on);

/** A mesh for a pole: a hidden one from the pool, or a new one (built once, then reused for the rest of the effect). -1 if it can't be made. */
function takeMesh(ctx, far) {
  const { game, state } = ctx;
  const free = far ? state.freeFar : state.freeNear;
  if (free.length) return free.pop();
  const m = far ? state.poleFar : state.pole;
  const n = game.spawnProp(m.verts, m.tris, PALETTE);
  if (n < 0) {
    if (!state.warned) ctx.log?.("pole failed: " + game.getPhysics("lastError"));
    state.warned = true;
    return -1;
  }
  game.setPropSingleSided(n);
  setVisible(ctx, n, false);
  state.meshes.push(n);
  state.meshFar.set(n, far);
  return n;
}

/** The pole lets go of its mesh: hidden, and back in the pool. */
function giveBack(ctx, pole) {
  if (pole.mesh < 0) return;
  const { state } = ctx;
  setVisible(ctx, pole.mesh, false);
  (state.meshFar.get(pole.mesh) ? state.freeFar : state.freeNear).push(pole.mesh);
  pole.mesh = -1;
  pole.mode = null;
}

function dropStation(ctx, k) {
  for (const pole of ctx.state.poles.get(k) || []) giveBack(ctx, pole);
  ctx.state.poles.delete(k);
}

function syncPoles(ctx, on) {
  const { state } = ctx;
  const route = state.route;
  const want = new Set();
  if (on) {
    const lo = on.dir > 0 ? on.s - BEHIND : on.s - AHEAD;
    const hi = on.dir > 0 ? on.s + AHEAD : on.s + BEHIND;
    for (let u = Math.ceil(lo / route.spacing); u <= Math.floor(hi / route.spacing); u++) want.add(((u % route.count) + route.count) % route.count);
  }
  for (const k of [...state.poles.keys()]) if (!want.has(k)) dropStation(ctx, k);
  let made = 0;
  // nearest to the car first
  const order = [...want].filter((k) => !state.poles.has(k));
  if (on) order.sort((a, b) => Math.abs(distS(route, a, on.s)) - Math.abs(distS(route, b, on.s)));
  for (const k of order) {
    if (made >= MAX_NEW_PER_SYNC) break;
    makeStation(ctx, route, k);
    made++;
  }
}

/**
 * Brings the poles' meshes up to date for a car at p (x, z, heading hx, hz): a pole in view gets the full or the simple mesh by its distance,
 * one that is not (behind the car, or off to the side beyond the picture) gives its mesh back. Only what changed is written to the game.
 */
function cullPoles(ctx, p) {
  const { state } = ctx;
  const hl = Math.hypot(p.hx, p.hz) || 1, hx = p.hx / hl, hz = p.hz / hl;
  const need = [];
  for (const list of state.poles.values()) {
    for (const pole of list) {
      const dx = pole.x - p.x, dz = pole.z - p.z;
      const ahead = dx * hx + dz * hz, side = Math.abs(-dx * hz + dz * hx), d = Math.hypot(dx, dz);
      if (!(ahead > CULL_BEHIND && side < ahead * CULL_SLOPE + CULL_SIDE)) { giveBack(ctx, pole); continue; }
      const near = pole.mode === "near" ? d < NEAR_DIST + NEAR_HYST : d < NEAR_DIST - NEAR_HYST * (pole.mode === "far" ? 1 : 0);
      const mode = near ? "near" : "far";
      if (mode === pole.mode) continue;
      need.push({ pole, mode, d });
    }
  }
  need.sort((a, b) => a.d - b.d);                      // nearest first
  let built = 0;
  for (const { pole, mode } of need) {
    const far = mode === "far";
    const pooled = (far ? state.freeFar : state.freeNear).length > 0;
    if (!pooled && built >= MAX_MESH_PER_PASS) continue;   // a new mesh costs a few ms: the rest next pass (a pole that has a mesh keeps it meanwhile)
    giveBack(ctx, pole);                                   // (the other kind, if it had one)
    const n = takeMesh(ctx, far);
    if (n < 0) continue;
    if (!pooled) built++;
    const m = `${PHYS}::props.${n}`;
    ctx.bridge.set(`${m}.x`, pole.x);
    ctx.bridge.set(`${m}.y`, pole.y);
    ctx.bridge.set(`${m}.z`, pole.z);
    ctx.bridge.set(`${m}.rotationY`, pole.rot);
    setVisible(ctx, n, true);
    pole.mesh = n;
    pole.mode = mode;
  }
}

/** Signed distance along the loop from arc length s to pole k (shortest way round). */
function distS(route, k, s) {
  let d = k * route.spacing - s;
  d = ((d % route.total) + route.total) % route.total;
  return d > route.total / 2 ? d - route.total : d;
}

// ---- effect -----------------------------------------------------------------------------------------------------
export default {
  id: "electric_vehicle",
  name: "Chinese import",
  duration: 30,
  stack: "extend",           // triggered again while it runs: the time is added

  start(ctx) {
    const { state, game, bridge } = ctx;
    state.base = null;
    state.ownMat = bridge.num("common.RGameCommon::g_TrackID", 1) !== 1;
    if (state.ownMat) ensureAtlases();
    state.poles = new Map();               // station k -> its poles ({ x, y, z, rot, mode, mesh })
    state.pole = buildPole();
    state.poleFar = buildPole(true);
    state.meshes = [];                     // every pole mesh made (dropped at the end)
    state.meshFar = new Map();             // mesh -> is it the simple one
    state.freeNear = []; state.freeFar = [];   // meshes not in use (hidden)
    state.cullAcc = CULL_MS;
    state.path = readPath(ctx);
    state.route = state.path.length >= 4 ? buildRoute(state.path) : null;
    state.syncAcc = SYNC_MS;
    state.charging = false;
    state.crash = new WheelCrash(ctx, {
      hide: (i) => { if (ctx.bridge.get(ctx.game.player("chaosPhys.bodyOn")) === true) setBody(ctx, i); },
      keep: () => {},
      show: () => { if (ctx.bridge.get(ctx.game.player("chaosPhys.bodyOn")) === true) setBody(ctx, null); },
    }, () => {
      ctx.log?.("barrel crash over");
    });
    state.pickups = bridge.num(`${PHYS}::oilPickups`, 0);
    state.lastFuel = null;
    state.bolts = null;
    ensureBolts(ctx);
    applyCar(ctx);
    if (!state.route) ctx.log?.("Chinese import: no track path, no poles");
    if (game.isRacing()) setWheels(game, false);
    state.iconAcc = 0;
    game.setOilIcon(true);
  },

  tick(ctx, dtMs) {
    const { bridge, game, state } = ctx;
    if (state.ownMat) uploadAtlas(ctx);
    applyCar(ctx);
    state.iconAcc = (state.iconAcc ?? 0) + dtMs;
    if (state.iconAcc >= ICON_MS) { state.iconAcc = 0; game.setOilIcon(true); }   // the HUD brings the barrel back when it rebuilds the gauge
    if (bridge.get(game.player("chaosPhys.bodyOn")) === true) setWheels(game, false);   // the LOD code shows them again now and then
    if (!game.isRacing()) { showBolts(ctx, false, dtMs); return; }

    // remember the fuel level from before any barrel: the barrel's +300 is cancelled when one is collected
    const pickups = bridge.num(`${PHYS}::oilPickups`, 0);
    if (pickups <= state.pickups) state.lastFuel = game.getFuel();

    // crashed (a barrel was collected): the car halts and is put back, nothing else happens meanwhile
    if (state.crash.tick(dtMs)) {
      setCharging(ctx, false);
      showBolts(ctx, false, dtMs);
      return;
    }
    // a fuel barrel was collected since the last frame
    if (pickups > state.pickups) {
      state.pickups = pickups;
      // the game has just added +300: put the tank back to what it was, minus the energy loss
      const max = game.getMaxFuel();
      const before = state.lastFuel ?? Math.max(1, (game.getFuel() ?? 0) - 300);
      game.setFuel(Math.max(1, before - BARREL_ENERGY_LOSS * max));
      state.lastFuel = game.getFuel();
      const wheel = state.crash.trigger();
      ctx.log?.(`fuel barrel: ${WHEEL_NAMES[wheel]} wheel lost`);
      ctx.engine.dispatchEvent(new CustomEvent("barrelcrash", { detail: { wheel: WHEEL_NAMES[wheel] } }));
      setCharging(ctx, false);
      showBolts(ctx, false, dtMs);
      return;
    }
    if (!state.route) { showBolts(ctx, false, dtMs); return; }

    const p = {
      x: bridge.num(game.player("currState.loc.x"), 0),
      z: bridge.num(game.player("currState.loc.z"), 0),
      hx: bridge.num(game.player("m_Direction.x"), 0),
      hz: bridge.num(game.player("m_Direction.z"), 1),
    };
    const on = playerOnRoute(state.route, p);
    state.lat = on.lat;

    state.syncAcc += dtMs;
    state.cullAcc += dtMs;
    let moved = false;
    if (state.syncAcc >= SYNC_MS) {
      state.syncAcc = 0;
      syncPoles(ctx, on);
      moved = true;
    }
    if (moved || state.cullAcc >= CULL_MS) {
      state.cullAcc = 0;
      cullPoles(ctx, p);
    }

    // charging: the outermost lane on either side of the road
    const out = bridge.get(game.player("isCarOut")) === true;
    const inZone = !out && (on.lat <= OUTER_RIGHT || on.lat >= OUTER_LEFT) && Math.abs(on.lat) < 2200;
    if (inZone) {
      const fuel = game.getFuel();
      const max = game.getMaxFuel();
      if (fuel != null && fuel < max) game.setFuel(fuel + CHARGE_PER_SECOND * dtMs / 1000);
    } else if (!game.isPaused() && bridge.num(game.player("m_bAccel"), 0) !== 0) {
      // electric motors use more energy: extra on top of the game's own use (throttle or brake held)
      const fuel = game.getFuel();
      if (fuel != null && fuel > 1) game.setFuel(Math.max(1, fuel - EXTRA_DRAIN_PER_SECOND * dtMs / 1000));
    }
    showBolts(ctx, inZone, dtMs);
    setCharging(ctx, inZone);
  },

  stop(ctx) {
    const { bridge, game, state } = ctx;
    for (const n of state.meshes || []) game.dropProp(n);   // only our own props: other effects share the list
    state.meshes = []; state.freeNear = []; state.freeFar = []; state.poles = new Map();
    state.crash?.finish();                 // ended mid-crash: put the car back, remove the loose wheels
    for (const n of state.bolts || []) game.dropProp(n);
    state.bolts = null;
    game.setOilIcon(false);                // the barrel back on the HUD's fuel gauge
    setWheels(game, true);
    if (bridge.get(game.player("chaosPhys.bodyOn")) !== true) return;     // a new car, nothing to undo
    bridge.call(`${PHYS}::restoreBodyPlayer`, []);
    const b = state.base;
    if (b) {
      bridge.set(game.player("m_MaxVel"), b.maxVel);
      bridge.set(game.player("m_Accel"), b.accel);
      bridge.set(game.player("m_TurnFact"), b.turn);
      bridge.set(game.player("chaosPhys.baseMaxVel"), b.maxVel);
      bridge.set(game.player("chaosPhys.prevCap"), b.maxVel);
    }
  },
};
