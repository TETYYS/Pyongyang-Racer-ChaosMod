// Track helpers shared by effects that put things on the road (Heavy Traffic, Pot Holes).
//
// The track is described by a waypoint path (m_Terrain.m_path.m_lPath): the line the game puts the player
// back on after "return to track". It runs along the middle of the road (the double yellow line). Lanes are
// sideways offsets from it, measured to the right of the direction of travel.

export function readPath(ctx) {
  const { bridge, game } = ctx;
  const P = game.client("m_Terrain.m_path.m_lPath");
  const n = bridge.num(P + ".length", 0);
  const path = [];
  for (let i = 0; i < n; i++) path.push([bridge.num(`${P}.${i}.x`, 0), bridge.num(`${P}.${i}.z`, 0)]);
  return path;
}

export const nextIdx = (path, i, dir) => {
  const n = path.length;
  let j = i + dir;
  if (j >= n) j = 1;          // the first and last waypoints are the same spot
  if (j < 0) j = n - 2;
  return j;
};

/** Player pose: position, direction it faces, velocity (units/tick). */
export function playerPose(ctx) {
  const { bridge, game } = ctx;
  return {
    x: bridge.num(game.player("currState.loc.x"), 0),
    z: bridge.num(game.player("currState.loc.z"), 0),
    y: bridge.num(game.player("currState.loc.y"), 0),
    hx: bridge.num(game.player("m_Direction.x"), 0),
    hz: bridge.num(game.player("m_Direction.z"), 1),
    vx: bridge.num(game.player("currState.vel.x"), 0),
    vz: bridge.num(game.player("currState.vel.z"), 0),
  };
}

/** Index of the waypoint nearest to a spot, and which way along the path the player is facing. */
export function locate(path, p) {
  let best = Infinity, bi = 0;
  for (let i = 0; i < path.length; i++) {
    const dx = path[i][0] - p.x, dz = path[i][1] - p.z;
    const d = dx * dx + dz * dz;
    if (d < best) { best = d; bi = i; }
  }
  const j = nextIdx(path, bi, 1);
  const dir = ((path[j][0] - path[bi][0]) * p.hx + (path[j][1] - path[bi][1]) * p.hz) < 0 ? -1 : 1;
  let t = bi;
  if ((path[t][0] - p.x) * p.hx + (path[t][1] - p.z) * p.hz < 0) t = nextIdx(path, bi, dir);
  return { t, dir };
}

/** Spot `dist` units ahead along the path from the player, and the waypoint to head for from there. */
export function walkAhead(path, p, loc, dist) {
  let cx = p.x, cz = p.z, t = loc.t, run = dist;
  for (let guard = 0; guard < path.length; guard++) {
    const tx = path[t][0] - cx, tz = path[t][1] - cz;
    const seg = Math.hypot(tx, tz);
    if (seg >= run && seg > 0.001) return { x: cx + tx / seg * run, z: cz + tz / seg * run, t };
    run -= seg;
    cx = path[t][0]; cz = path[t][1];
    t = nextIdx(path, t, loc.dir);
  }
  return null;
}

/** The point `dist` ahead on the path and the direction of travel there ({ x, z, sx, sz }), or null if there is no room. */
export function frameAt(path, p, loc, dist) {
  const spot = walkAhead(path, p, loc, dist);
  if (!spot) return null;
  const prev = nextIdx(path, spot.t, -loc.dir);
  let sx = path[spot.t][0] - path[prev][0], sz = path[spot.t][1] - path[prev][1];
  const l = Math.hypot(sx, sz) || 1;
  sx /= l; sz /= l;
  return { x: spot.x, z: spot.z, sx, sz };
}

/**
 * Could the thing at (x, z) be in the picture of the chase camera behind the car at pose p (x, z, hx, hz)? Meant for hiding meshes that can't
 * be seen: the game projects every triangle of a visible mesh whether it is on screen or not (~8 us a triangle). Conservative: the camera
 * stands ~200 behind the car and lags its heading in a drift, so the cone is 66 degrees to each side (the picture is 37 half-width at 4:3,
 * ~50 at 21:9) and the thing may be `radius` big. Not for the free cameras of the cutscene effects.
 */
export function maybeInView(p, x, z, radius = 0) {
  const hl = Math.hypot(p.hx, p.hz) || 1, hx = p.hx / hl, hz = p.hz / hl;
  const dx = x - p.x, dz = z - p.z;
  const ahead = dx * hx + dz * hz, side = Math.abs(-dx * hz + dz * hx);
  return ahead > -700 - radius && side < Math.max(0, ahead) * 2.2 + 600 + radius;
}

/** World position of the sideways offset `lat` (+ = the player's left) in a frame. */
export const worldAt = (fr, lat) => ({ x: fr.x - fr.sz * lat, z: fr.z + fr.sx * lat });

/** Position of a world point in a frame: along the road and sideways (+ = the player's left). */
export const alongOf = (fr, x, z) => (x - fr.x) * fr.sx + (z - fr.z) * fr.sz;
export const latOf = (fr, x, z) => -(x - fr.x) * fr.sz + (z - fr.z) * fr.sx;
