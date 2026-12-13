// Pot Holes - pot holes keep turning up on the road ahead. Drive into one and the car loses a wheel, you get a
// penalty (+5 s on the race clock) and the car is put back on the track.
//
// * The holes are flat dark patches with a lighter, broken rim, built here as a mesh (a different, slightly
//   ragged one each time) and put in the scene with chaosmod.CarPhysics.spawnProp() (tools/carphysics.py).
//   Needs a rebuilt PYracer_chaos.swf.
// * They appear 9000-17000 units ahead of the car (the edge of the view), on the racing line's side of the
//   road mostly, and are removed once they are well behind or far away. A handful are on the road at a time.
// * Driving into one is checked here: the car's path since the last frame is tested against the hole's circle
//   (the game moves the car 12 times a second, up to 300 units a tick, so a plain "is it inside" test would
//   let it jump over a hole).
// * Crawling over a hole (under MIN_HIT_SPEED) does nothing. At speed, the hit: one random wheel disappears
//   (the mesh is hidden; the game's own LOD code can show it again, so it is hidden every frame), +5 s go on the
//   clock (game.addTimePenalty), the car skids to a halt and after a moment is put back with the game's own
//   ReturnToTrack(); the wheel comes back with it. The hole that did it is gone, and so are the ones near the spot the car is put down.
// * The lost wheel is also thrown off as a loose wheel (a small prop mesh, moved from here with a bit of
//   ballistic physics) that bounces away down the road, so the loss can be seen from the chase camera.

import { readPath, nextIdx, playerPose, locate, walkAhead } from "../track.js";
import { WheelCrash, WHEEL_NAMES } from "../wheel-crash.js";

const PHYS = "chaosmod.CarPhysics";
const LANES = [-265, -660, -1060];          // lane centres, to the right of the path (see heavy-traffic.js)
const LANES_ONCOMING = [-150, -640, -1040];
const ONCOMING_SHARE = 0.2;                 // share of the holes in the oncoming lanes
const LANE_JITTER = 170;                    // random sideways offset inside a lane
const MAX_HOLES = 28;
const SPAWN_EVERY_MS = 450;
const SPAWN_MIN = 9000, SPAWN_MAX = 17000;  // spawn this far ahead (along the path)
const MIN_GAP = 900;                      // no new hole closer than this to another (of the same activation)
const OVERLAP_GAP = 600;                    // ... and closer than this to a hole of another activation (they would lie on top of each other)
const DROP_FAR = 30000, DROP_BEHIND = 5000;
const RADIUS_MIN = 190, RADIUS_MAX = 270;   // size of a hole
const HIT_SCALE = 0.8, HIT_EXTRA = 40;      // hit circle = radius * HIT_SCALE + HIT_EXTRA (the car is ~140 wide)
const LIFT = 6;                             // the patch floats this far above the ground
const PENALTY_SECONDS = 5;
const MIN_HIT_SPEED = 600;                  // units/s (top speed is 3600): slower than this rolls over a hole harmlessly
const CLEAR_RADIUS = 2500;                  // holes this close to where the car is put down are removed

// colours: hole centre, hole wall, rim
const PALETTE = [0x0b0908, 0x26211d, 0x75705f];
const SIDES = 14;

/** A ragged disc: centre, wall ring and rim ring as flat triangles. Returns { verts, tris }. */
function buildHole(radius) {
  const verts = [0, LIFT, 0];
  const ring = (r, jitter) => {
    const first = verts.length / 3;
    for (let i = 0; i < SIDES; i++) {
      const a = (i / SIDES) * Math.PI * 2 + (Math.random() - 0.5) * 0.15;
      const rr = r * (1 + (Math.random() * 2 - 1) * jitter);
      verts.push(Math.cos(a) * rr, LIFT, Math.sin(a) * rr);
    }
    return first;
  };
  const inner = ring(radius * 0.45, 0.12);
  const wall = ring(radius * 0.75, 0.1);
  const rim = ring(radius, 0.14);
  const tris = [];
  for (let i = 0; i < SIDES; i++) {
    const j = (i + 1) % SIDES;
    tris.push(0, inner + i, inner + j, 0);                       // centre
    tris.push(inner + i, wall + i, wall + j, 1);                 // wall ring
    tris.push(inner + i, wall + j, inner + j, 1);
    tris.push(wall + i, rim + i, rim + j, 2);                    // rim ring
    tris.push(wall + i, rim + j, wall + j, 2);
  }
  return { verts, tris };
}

/** Where a hole goes: `lane` offset from the path at the spot `dist` ahead, in the player's or the oncoming lanes. */
function holeSpot(path, p, loc, dist) {
  const spot = walkAhead(path, p, loc, dist);
  if (!spot) return null;
  const oncoming = Math.random() < ONCOMING_SHARE;
  const lanes = oncoming ? LANES_ONCOMING : LANES;
  const lane = lanes[Math.floor(Math.random() * lanes.length)] + (Math.random() * 2 - 1) * LANE_JITTER;
  const dir = oncoming ? -loc.dir : loc.dir;
  const t = oncoming ? nextIdx(path, spot.t, -loc.dir) : spot.t;
  const prev = nextIdx(path, t, -dir);
  let sx = path[t][0] - path[prev][0], sz = path[t][1] - path[prev][1];
  const l = Math.hypot(sx, sz) || 1;
  sx /= l; sz /= l;
  return { x: spot.x - sz * lane, z: spot.z + sx * lane };
}

// There can be several activations of this effect at once (stack "multi"): each has its own holes and timer, but there is only one car.
const others = (ctx) => ctx.engine.instances(ctx.effect.id).filter((c) => c !== ctx);
const allHoles = (ctx) => ctx.engine.instances(ctx.effect.id).flatMap((c) => c.state.holes || []);
/** Another activation has the car crashed or just put back (its wheel is off / the car is safe for a moment): no hole counts then. */
const otherBusy = (ctx) => others(ctx).some((c) => c.state.crash && (c.state.crash.crashed || c.state.crash.safeMs > 0));

function spawn(ctx, p, loc) {
  const { bridge, game, state } = ctx;
  const spot = holeSpot(state.path, p, loc, SPAWN_MIN + Math.random() * (SPAWN_MAX - SPAWN_MIN));
  if (!spot) return;
  // (the spacing is each activation's own, so two of them make twice the holes; only a hole right on top of another one is refused)
  for (const h of allHoles(ctx)) if (Math.hypot(h.x - spot.x, h.z - spot.z) < (state.holes.includes(h) ? MIN_GAP : OVERLAP_GAP)) return;
  const y = bridge.call(game.client("m_Terrain.GetHeightInfo"), [spot.x, spot.z]);
  if (typeof y !== "number") return;      // off the map
  const radius = RADIUS_MIN + Math.random() * (RADIUS_MAX - RADIUS_MIN);
  const model = buildHole(radius);
  const n = game.spawnProp(model.verts, model.tris, PALETTE, 0);   // lies on the road: the car always draws over it
  if (n < 0) {
    if (!state.warned) ctx.log?.("pot hole failed: " + game.getPhysics("lastError"));
    state.warned = true;
    return;
  }
  const m = `${PHYS}::props.${n}`;
  bridge.set(`${m}.x`, spot.x);
  bridge.set(`${m}.y`, y);
  bridge.set(`${m}.z`, spot.z);
  bridge.set(`${m}.rotationY`, Math.random() * 360);
  state.holes.push({ n, x: spot.x, z: spot.z, hit: radius * HIT_SCALE + HIT_EXTRA });
}

function removeHole(ctx, hole) {
  ctx.game.dropProp(hole.n);
  ctx.state.holes = ctx.state.holes.filter((h) => h !== hole);
}

/** Did the car's path from (x0,z0) to (x1,z1) go through the circle of this hole? */
function crossed(hole, x0, z0, x1, z1) {
  const dx = x1 - x0, dz = z1 - z0;
  const len2 = dx * dx + dz * dz;
  let t = len2 > 1e-6 ? ((hole.x - x0) * dx + (hole.z - z0) * dz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x0 + dx * t - hole.x, z0 + dz * t - hole.z) < hole.hit;
}

function loseWheel(ctx, hole) {
  const { state } = ctx;
  const wheel = state.crash.trigger();
  const count = ctx.game.addTimePenalty(PENALTY_SECONDS);
  ctx.log?.(`${WHEEL_NAMES[wheel]} wheel lost, penalty #${count} (+${PENALTY_SECONDS} s)`);
  ctx.engine.dispatchEvent(new CustomEvent("penalty", { detail: { count, seconds: PENALTY_SECONDS, wheel: WHEEL_NAMES[wheel] } }));
  removeHole(ctx, hole);
}

export default {
  id: "pot_holes",
  name: "Pot Holes",
  duration: 30,
  stack: "multi",            // triggered again while it runs: a second activation, with its own holes and timer (twice the holes)

  start(ctx) {
    ctx.state.holes = [];
    // (the car is put down somewhere: the holes near it are removed, those of the other activations too)
    ctx.state.crash = new WheelCrash(ctx, {}, () => { ctx.state.clearNear = true; for (const c of others(ctx)) c.state.clearNear = true; });
    ctx.state.acc = SPAWN_EVERY_MS;
    ctx.state.warned = false;
    ctx.state.path = readPath(ctx);
    ctx.state.clearNear = false;
    ctx.state.last = null;
  },

  tick(ctx, dtMs) {
    const { game, state } = ctx;
    if (!game.isRacing() || state.path.length < 4) return;
    const p = playerPose(ctx);
    const speed = Math.hypot(p.vx, p.vz) * 12;      // units/s
    if (state.crash.tick(dtMs)) {      // crashed: halting / waiting to be put back
      state.last = null;
      return;
    }
    const busy = otherBusy(ctx);       // another activation's wheel is off: this one must not take a second one

    if (state.clearNear) {
      state.clearNear = false;
      for (const h of [...state.holes]) if (Math.hypot(h.x - p.x, h.z - p.z) < CLEAR_RADIUS) removeHole(ctx, h);
    }

    // driving into a hole
    const last = state.last || p;
    state.last = busy ? null : { x: p.x, z: p.z };
    if (!busy && state.crash.safeMs <= 0) {
      for (const h of state.holes) {
        if (h.slow || !crossed(h, last.x, last.z, p.x, p.z)) continue;
        if (speed < MIN_HIT_SPEED) { h.slow = true; continue; }   // crawled over it: nothing happens
        loseWheel(ctx, h);
        return;
      }
    }

    // remove holes that are far away or well behind
    for (const h of [...state.holes]) {
      const dx = h.x - p.x, dz = h.z - p.z;
      const d = Math.hypot(dx, dz);
      const behind = -(dx * p.hx + dz * p.hz);
      if (d > DROP_FAR || (behind > DROP_BEHIND && d > DROP_BEHIND)) removeHole(ctx, h);
    }

    // add one now and then
    state.acc += dtMs;
    if (state.acc >= SPAWN_EVERY_MS && state.holes.length < MAX_HOLES) {
      state.acc = 0;
      spawn(ctx, p, locate(state.path, p));
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    state.crash.finish();               // ended while the car was still wheel-less: finish the respawn
    for (const h of state.holes) game.dropProp(h.n);     // only our own props: other effects share the list
    state.holes = [];
  },
};
