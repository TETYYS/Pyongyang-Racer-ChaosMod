// Heavy Traffic - cars (SUVs and vans) drive along the road ahead of you, slower than your top speed.
//
// * The cars are the same ones that stand parked in Pyongyang's map. Those are baked into the terrain mesh, so
//   traffic-cars.js holds a copy of their geometry and the patched game builds new meshes from it with
//   chaosmod.CarPhysics.spawnTraffic() (tools/carphysics.py). Their colour atlases are stored as pictures in
//   chaos/assets/traffic and sent to the game as materials (makeTrafficMat), so the cars look the same on every
//   course (other maps have no car materials of their own).
// * They follow the track's waypoint path (the line the player's car is put back on by "return to
//   track"; it runs along the middle of the road) in the three lanes to its right, steering towards the next waypoint
//   like the game's AI would, so they round the bends. Every car has its own speed, 35-60% of the car's
//   normal top speed (300 units/tick, 12 ticks/s); a car stuck behind a slower one slows down to match.
// * About half of the cars come the other way, in the lanes to the player's left (their own right-hand side).
// * New cars appear well ahead of the player (out of sight, at the edge of the view), and cars that are
//   far behind or far ahead are removed again, so a handful are on the road at any time.
// * Nürburgring (any course but Pyongyang): one-way racing traffic. All cars drive the track's way, in three lanes, and
//   they are FASTER than the player's normal top speed (115-150%). They appear behind the player and overtake;
//   cars far ahead or behind are removed again.
// * Touching one is a violation, the same as bumping a parked car in Pyongyang (the collision pop-up, see violations.js).
// * A rocket (Griefer trollface) can blow a car up: that car is gone, the effect goes on.
// * They are solid: driving into one pushes the player out of it, and the player's speed in the direction
//   of the hit is taken away (rear-ending a car slows you down to its speed). Test arena switches this off.
//
// The meshes are moved by the game itself, once per game tick like the player and the camera (CarPhysics.setVel /
// stepKin, tools/carphysics.py): this file only sets each car's velocity and heading and reads its position back.
// (Writing positions every browser frame made the cars glide while everything else stepped at 12 Hz.)

import CARS from "./traffic-cars.js";
import { ensureAtlases, uploadAtlas, pickMaterial } from "./traffic-textures.js";
import { readPath, nextIdx, playerPose, locate, walkAhead } from "../track.js";

const PHYS = "chaosmod.CarPhysics";
const TOP_SPEED = 300 * 12;              // normal top speed, units/second
const SPEED_MIN = 0.35, SPEED_MAX = 0.6; // of that
// The road has three lanes per direction. Lane centres were measured by putting test cars next to the lane
// lines. The path runs along the double yellow line; a car's lane is its sideways offset from it, measured to
// the right of its own direction of travel (negative; + would be to the left). The path is a little off the
// middle of the road, so the two directions differ: oncoming cars use their own set.
const LANES = [-265, -660, -1060];
const LANES_ONCOMING = [-150, -640, -1040];
const MAX_CARS = 36;
// One-way course (Nürburgring). The road is ~2300 wide and the waypoint path runs along its middle.
const RING_LANES = [-600, 0, 600];
const RING_SPEED_MIN = 1.15, RING_SPEED_MAX = 1.5;   // of the normal top speed
const RING_MAX_CARS = 28;
const RING_BEHIND_MIN = 9000, RING_BEHIND_MAX = 17000;   // spawn this far behind the player
const RING_DROP_FAR = 26000;
const RING_TURN_RATE = 2.6;              // they are fast: they have to be able to take the bends
const ONCOMING_SHARE = 0.5;            // share of the cars that come the other way
const SPAWN_EVERY_MS = 200;
const SPAWN_MIN = 10000, SPAWN_MAX = 20000;  // spawn this far ahead (along the path)
const DROP_FAR = 34000;                  // removed when further than this from the player...
const DROP_BEHIND = 6000;                // ...or this far behind (in the direction the player is facing)
const MIN_GAP = 1100;                   // no new car closer than this to another one (of the same activation)
const OVERLAP_GAP = 600;                 // ... and closer than this to a car of another activation (they would drive through each other)
const TURN_RATE = 1.2;                   // rad/s, how fast a car can turn towards the next waypoint
const PLAYER_HALF_LEN = 150, PLAYER_HALF_WID = 70;   // the player's car, for collisions
const RESTITUTION = 0.25;
const BUMP_COOLDOWN_MS = 2000;           // a car you keep rubbing against is one violation, not one per frame

const rad2deg = 180 / Math.PI;

/** Aim point for a car heading for waypoint `t`: that waypoint shifted sideways into its lane. */
function retarget(path, car) {
  const prev = nextIdx(path, car.t, -car.dir);
  let sx = path[car.t][0] - path[prev][0], sz = path[car.t][1] - path[prev][1];
  const l = Math.hypot(sx, sz) || 1;
  sx /= l; sz /= l;
  car.sx = sx; car.sz = sz;
  car.tx = path[car.t][0] - sz * car.lane;
  car.tz = path[car.t][1] + sx * car.lane;
}

/** Every Heavy Traffic car on the road: there can be several activations of the effect (each with its own cars and its own timer). */
function allCars(ctx) {
  return ctx.engine.instances(ctx.effect.id).flatMap((c) => c.state.cars || []);
}

function spawn(ctx, path, p, loc) {
  const { bridge, game, state } = ctx;
  const kind = Math.random() < 0.5 ? "suv" : "van";
  const mesh = CARS[kind];
  const mat = pickMaterial(mesh);
  if (mat < 0) return;          // the pictures are still being sent to the game
  const ring = state.oneWay;
  let spot, oncoming = false, lanes = LANES;
  if (ring) {
    // one-way: the cars come from behind the player. Walk back along the path (spot.t is the waypoint behind the
    // spot); the car heads for the waypoint after it, in the player's direction.
    spot = walkAhead(path, p, { t: nextIdx(path, loc.t, -loc.dir), dir: -loc.dir },
      RING_BEHIND_MIN + Math.random() * (RING_BEHIND_MAX - RING_BEHIND_MIN));
    lanes = RING_LANES;
  } else {
    spot = walkAhead(path, p, loc, SPAWN_MIN + Math.random() * (SPAWN_MAX - SPAWN_MIN));
    // oncoming cars drive the same road the other way round: the same right-hand lanes of their own direction,
    // which are the left-hand ones for the player. spot.t is the waypoint ahead of the spot (in the player's
    // direction); an oncoming car heads for the one behind it.
    oncoming = Math.random() < ONCOMING_SHARE;
    if (oncoming) lanes = LANES_ONCOMING;
  }
  if (!spot) return;
  const car = { dir: oncoming ? -loc.dir : loc.dir, oncoming, lane: lanes[Math.floor(Math.random() * lanes.length)] };
  car.t = oncoming ? nextIdx(path, spot.t, -loc.dir) : ring ? nextIdx(path, spot.t, loc.dir) : spot.t;
  car.speed = ring ? TOP_SPEED * (RING_SPEED_MIN + Math.random() * (RING_SPEED_MAX - RING_SPEED_MIN))
    : TOP_SPEED * (SPEED_MIN + Math.random() * (SPEED_MAX - SPEED_MIN));
  // put it in its lane: the spot is on the path line, the lane is a sideways offset from it
  retarget(path, car);
  car.x = spot.x - car.sz * car.lane;
  car.z = spot.z + car.sx * car.lane;
  // (the spacing is each activation's own, so two of them make twice the traffic; only a car right on top of another one is refused)
  for (const o of allCars(ctx)) if (Math.hypot(o.x - car.x, o.z - car.z) < (state.cars.includes(o) ? MIN_GAP : OVERLAP_GAP)) return;
  car.hx = car.sx; car.hz = car.sz;
  car.w = mesh.size[0];
  car.l = mesh.size[1];
  const n = game.spawnTraffic(mesh.v, mesh.uv, mesh.t, mat);
  if (n < 0) {
    if (!state.warned) ctx.log?.("traffic car failed: " + game.getPhysics("lastError"));
    state.warned = true;
    return;
  }
  car.n = n;
  retarget(path, car);
  state.cars.push(car);
  place(ctx, car, true);
}

/**
 * Height and heading of the mesh, and its velocity (the game moves it in step with its own ticks, see CarPhysics.stepKin).
 * `teleport` also writes the position (a new car).
 */
function place(ctx, car, teleport = false) {
  const { bridge, game } = ctx;
  const m = `${PHYS}::traffic.${car.n}`;
  if (teleport) {
    bridge.set(`${m}.x`, car.x);
    bridge.set(`${m}.z`, car.z);
  }
  game.setMeshVelocity(0, car.n, car.hx * car.speed, car.hz * car.speed);
  const y = bridge.call(game.client("m_Terrain.GetHeightInfo"), [car.x, car.z]);
  if (typeof y === "number") bridge.set(`${m}.y`, y);
  // the mesh faces -z at rotationY 0 and the world's x axis runs right to left on screen
  bridge.set(`${m}.rotationY`, Math.atan2(-car.hx, -car.hz) * rad2deg);
}

/** Touching a traffic car is a violation, like bumping a parked car (one per BUMP_COOLDOWN_MS, however long the contact lasts). */
function bump(ctx) {
  const now = performance.now();
  const last = Math.max(...ctx.engine.instances(ctx.effect.id).map((c) => c.state.lastBump ?? -1e9));   // (shared by the activations: still one violation)
  if (now - last < BUMP_COOLDOWN_MS) return;
  ctx.state.lastBump = now;
  ctx.engine.violations.report("traffic");
}

/** A rocket destroyed this car (assault.js): it is gone, the effect carries on. */
function destroy(ctx, car) {
  drop(ctx, car);
  ctx.state.cars = ctx.state.cars.filter((c) => c !== car);
}

function drop(ctx, car) {
  ctx.bridge.call(`${PHYS}::dropTraffic`, [car.n]);
}

/**
 * Takes this activation's cars off the road. The traffic list is shared with Road Rage (its car is one of the list's meshes)
 * and with the other activations of this effect, and clearTraffic would remove their cars too (and renumber the list
 * under them), so the whole list is only cleared when none of them is running; otherwise just our own cars are dropped.
 */
function removeAll(ctx) {
  if (ctx.engine.active.some((a) => a.ctx !== ctx && (a.effect.id === "road_rage" || a.effect.id === ctx.effect.id))) {
    for (const car of ctx.state.cars || []) drop(ctx, car);
  } else {
    ctx.bridge.call(`${PHYS}::clearTraffic`, []);
  }
}

/** Bounce the player off a car it is overlapping. */
export function collide(ctx, car, p) {
  const { bridge, game } = ctx;
  const rx = p.x - car.x, rz = p.z - car.z;
  const px = -car.hz, pz = car.hx;                 // sideways axis of the car
  const along = rx * car.hx + rz * car.hz;
  const lat = rx * px + rz * pz;
  const halfL = car.l / 2 + PLAYER_HALF_LEN;
  const halfW = car.w / 2 + PLAYER_HALF_WID;
  if (Math.abs(along) >= halfL || Math.abs(lat) >= halfW) return false;

  // push out along the axis that is overlapped least; n = unit vector from the car towards the player
  const penA = halfL - Math.abs(along), penL = halfW - Math.abs(lat);
  let nx, nz, pen;
  if (penA < penL) { const s = along >= 0 ? 1 : -1; nx = car.hx * s; nz = car.hz * s; pen = penA; }
  else { const s = lat >= 0 ? 1 : -1; nx = px * s; nz = pz * s; pen = penL; }
  bridge.set(game.player("currState.loc.x"), p.x + nx * pen);
  bridge.set(game.player("currState.loc.z"), p.z + nz * pen);

  // velocity in units/tick; the part of the player's speed (relative to the car) that goes into the car is removed
  // (a car coming towards the player counts as a wall: its own speed would send the player backwards)
  const same = car.hx * p.hx + car.hz * p.hz > 0;
  const cvx = same ? car.hx * car.speed / 12 : 0, cvz = same ? car.hz * car.speed / 12 : 0;
  let rvx = p.vx - cvx, rvz = p.vz - cvz;
  const vn = rvx * nx + rvz * nz;
  if (vn < 0) {
    rvx -= nx * vn * (1 + RESTITUTION);
    rvz -= nz * vn * (1 + RESTITUTION);
    bridge.set(game.player("currState.vel.x"), cvx + rvx);
    bridge.set(game.player("currState.vel.z"), cvz + rvz);
    p.vx = cvx + rvx; p.vz = cvz + rvz;
  }
  p.x += nx * pen; p.z += nz * pen;
  return true;
}

export default {
  id: "heavy_traffic",
  name: "Heavy Traffic",
  duration: 40,
  stack: "multi",            // triggered again while it runs: a second activation, with its own cars and timer (twice the traffic)

  start(ctx) {
    ctx.state.cars = [];
    ctx.state.acc = SPAWN_EVERY_MS;
    ctx.state.warned = false;
    ctx.state.path = readPath(ctx);
    // track 1 is Pyongyang (two-way traffic); every other course has a single carriageway
    ctx.state.oneWay = ctx.bridge.num("common.RGameCommon::g_TrackID", 1) !== 1;
    ensureAtlases();
    removeAll(ctx);            // (cars left over from an earlier run; with no other traffic running the whole list is cleared)
    ctx.engine.targets.provide(ctx.key, () => ctx.state.cars.map((car) => (
      { key: car, x: car.x, z: car.z, hx: car.hx, hz: car.hz, halfLen: car.l / 2, halfWid: car.w / 2, hit: () => destroy(ctx, car) })));
  },

  tick(ctx, dtMs) {
    const { game, state } = ctx;
    if (!game.isRacing() || state.path.length < 4) return;
    const dt = Math.min(dtMs, 100) / 1000;
    const p = playerPose(ctx);
    const ring = state.oneWay;
    uploadAtlas(ctx);

    // where the game has moved the cars to
    for (const car of state.cars) {
      car.x = ctx.bridge.num(`${PHYS}::traffic.${car.n}.x`, car.x);
      car.z = ctx.bridge.num(`${PHYS}::traffic.${car.n}.z`, car.z);
    }
    // steer the cars (the game moves them: place() sets their velocity)
    const everyCar = allCars(ctx);        // (a car also keeps its distance to the cars of another activation)
    for (const car of state.cars) {
      // next waypoint once the current one is (nearly) reached
      for (let k = 0; k < 3; k++) {
        const remaining = (car.tx - car.x) * car.sx + (car.tz - car.z) * car.sz;
        if (remaining > 900) break;
        car.t = nextIdx(state.path, car.t, car.dir);
        retarget(state.path, car);
      }
      // turn towards it (limited turn rate), keep the speed
      let diff = Math.atan2(car.tz - car.z, car.tx - car.x) - Math.atan2(car.hz, car.hx);
      while (diff > Math.PI) diff -= 2 * Math.PI;
      while (diff < -Math.PI) diff += 2 * Math.PI;
      const rate = ring ? RING_TURN_RATE : TURN_RATE;
      const turn = Math.max(-rate * dt, Math.min(rate * dt, diff));
      const ha = Math.atan2(car.hz, car.hx) + turn;
      car.hx = Math.cos(ha); car.hz = Math.sin(ha);

      // a slower car close ahead in about the same lane: match its speed instead of driving into it
      let speed = car.base ?? (car.base = car.speed);
      for (const o of everyCar) {
        if (o === car) continue;
        const ox = o.x - car.x, oz = o.z - car.z;
        const ahead = ox * car.hx + oz * car.hz;
        const side = Math.abs(ox * -car.hz + oz * car.hx);
        if (ahead > 0 && ahead < 900 && side < 320 && o.speed < speed && o.hx * car.hx + o.hz * car.hz > 0) speed = o.speed;
      }
      car.speed = speed;
      place(ctx, car);
      if (collide(ctx, car, p)) bump(ctx);
    }

    // remove cars that are far away or behind
    state.cars = state.cars.filter((car) => {
      const dx = car.x - p.x, dz = car.z - p.z;
      const d = Math.hypot(dx, dz);
      const behind = -(dx * p.hx + dz * p.hz);
      if (ring ? d > RING_DROP_FAR : (d > DROP_FAR || (behind > DROP_BEHIND && d > DROP_BEHIND))) { drop(ctx, car); return false; }
      return true;
    });

    // add one now and then
    state.acc += dtMs;
    if (state.acc >= SPAWN_EVERY_MS && state.cars.length < (ring ? RING_MAX_CARS : MAX_CARS)) {
      state.acc = 0;
      spawn(ctx, state.path, p, locate(state.path, p));
    }
  },

  stop(ctx) {
    ctx.engine.targets.withdraw(ctx.key);
    removeAll(ctx);
    ctx.state.cars = [];
  },
};
