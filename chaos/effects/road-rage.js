// Road Rage - an angry driver spawns out of view behind you, catches up and then harasses you at random: it tailgates,
// rams you from behind, overtakes and brake-checks you, or cuts in front and slows down to try to stop you.
//
// * The car (the SUV or van of Heavy Traffic, spawnTraffic) appears SPAWN_MIN..SPAWN_MAX units behind you along the
//   track's waypoint path, so it is out of view (the camera looks forward), and follows the road at your speed + CHASE_CLOSING.
// * Once it is within NEAR it tailgates you, TAIL_GAP behind and weaving a little. After a random wait it picks one of:
//     bump       - it speeds up to your speed + BUMP_CLOSING and drives into your rear. The collision (heavy-traffic.js'
//                  collide) shoves you up to its speed, and a hard hit also kicks the car sideways / into a spin
//                  (game.kickPlayer). It then backs off and tailgates again.
//     brakecheck - it overtakes on the side with more room, cuts in BRAKE_GAP ahead of you and brakes hard to
//                  BRAKE_FLOOR_SHARE of your speed for a moment. If you don't brake you run into its tail.
//     block      - the same, but at BLOCK_GAP; it then keeps in front of your nose, however you steer, and slows to a crawl
//                  over BLOCK_RAMP_MS to try to stop you, for BLOCK_MS.
//   After a brake-check or a block it speeds away ahead and, once it is far enough away, comes back from behind (out of view).
//   If you get past it while it is in front it drops back and tailgates instead.
// * The effect ends by itself: when its time is up the car drops back (or drives off if it is ahead) and is removed when far away.
// * Collisions use the same code as Heavy Traffic (the test arena switches them off; nothing is done while isCarOut).
//   The engine fires `roadrage` events ({ phase: "chase" | "tailgate" | "bump" | "brakecheck" | "block" | "fled" | "leaving", speed }).
//
// The car is moved by the game once per tick (CarPhysics.setVel, see heavy-traffic.js); this file steers it and reads it back.

import CARS from "./traffic-cars.js";
import { ensureAtlases, uploadAtlas, pickMaterial } from "./traffic-textures.js";
import { collide } from "./heavy-traffic.js";
import { readPath, playerPose, locate } from "../track.js";
import { clamp, approach, retarget, laneOffset, turnToward, drivePath, carBehind, follow } from "../chase.js";

const PHYS = "chaosmod.CarPhysics";
const SPAWN_MIN = 9000, SPAWN_MAX = 11000;    // the car starts this far behind you (along the path)
const RESPAWN_FAR = 26000;                    // lost it (you were put somewhere else): start again behind you
const LANE = -660;                            // chase lane, sideways from the path (+ = left), see heavy-traffic.js
const MIN_SPEED = 2000, CHASE_CLOSING = 1400; // units/s: it catches up at your speed + this (at least MIN_SPEED)
const ACCEL = 5000, BRAKE = 7000;             // units/s^2
const TURN_PATH = 1.2, TURN_NEAR = 2.4;       // rad/s turn rates (following the path / aiming at you)
const NEAR = 3500;                            // closer than this it aims at you instead of following the path
const TAIL_GAP = 430;                         // how far behind you it tailgates (centre to centre; contact is at ~300)
const KP = 2.5;                               // 1/s: speed correction per unit of gap error
const WEAVE = 110, WEAVE_RATE = 1.3;          // tailgating: it sways this far sideways, rad/s
const WAIT_MIN = 1500, WAIT_MAX = 4200;       // ms between its attacks
const MIN_ATTACK_SPEED = 900;                 // units/s: it doesn't bother you while you crawl
const BUMP_CLOSING = 1000, BUMP_MAX_MS = 3500;
const BACKOFF_MS = 900;                       // after a bump it hangs further back for this long
const PASS_OFFSET = 340;                      // sideways distance while overtaking (the cars are ~140 wide)
const PASS_MAX_MS = 9000;
const BRAKE_GAP = 1000, BRAKE_DECEL = 4500, BRAKE_FLOOR_SHARE = 0.3, BRAKE_HOLD_MS = 1000;
const BLOCK_GAP = 650, BLOCK_MS = 6000, BLOCK_RAMP_MS = 3000, BLOCK_CRAWL = 0.08;
const FLEE_MIN_SPEED = 4500, FLEE_ACCEL = 3600, FLEE_DROP = 14000, FLEE_MAX_MS = 8000;
const LEAVE_AT_MS = 1000, LEAVE_END_DIST = 12000, LEAVE_MAX_MS = 9000;
const KICK_MIN_REL = 500;                     // units/s: a bump slower than this just bumps

const rad2deg = 180 / Math.PI;
const rand = (lo, hi) => lo + Math.random() * (hi - lo);

function emit(ctx, phase, extra) {
  ctx.engine.dispatchEvent(new CustomEvent("roadrage", { detail: { phase, ...extra } }));
}

/** Height, heading and velocity of the mesh (the game moves it); `teleport` also writes the position. */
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
  bridge.set(`${m}.rotationY`, Math.atan2(-car.hx, -car.hz) * rad2deg);
}

function readCar(ctx, car) {
  car.x = ctx.bridge.num(`${PHYS}::traffic.${car.n}.x`, car.x);
  car.z = ctx.bridge.num(`${PHYS}::traffic.${car.n}.z`, car.z);
}

/** Puts the car `dist` units behind the player, driving the same way (creates the mesh the first time). False if no room. */
function spawn(ctx, p, dist) {
  const { game, bridge, state } = ctx;
  const car = carBehind(state.path, p, dist, LANE);
  if (!car) return false;
  car.speed = Math.max(MIN_SPEED, Math.hypot(p.vx, p.vz) * 12);
  if (state.car) {
    Object.assign(state.car, car);
  } else {
    const kind = Math.random() < 0.5 ? "suv" : "van";
    const mesh = CARS[kind];
    const mat = pickMaterial(mesh);
    if (mat < 0) return null;                 // the pictures are still being sent to the game
    const n = game.spawnTraffic(mesh.v, mesh.uv, mesh.t, mat);
    if (n < 0) { ctx.log?.("road rage car failed: " + game.getPhysics("lastError")); return false; }
    car.n = n;
    car.w = mesh.size[0];
    car.l = mesh.size[1];
    state.car = car;
  }
  state.mode = "chase";
  place(ctx, state.car, true);
  emit(ctx, "chase");
  return true;
}

function startTail(state, waitMs = rand(WAIT_MIN, WAIT_MAX)) {
  state.mode = "tail";
  state.wait = waitMs;
}

function startFlee(ctx, p) {
  const { engine, state } = ctx;
  const car = state.car;
  const loc = locate(state.path, { x: car.x, z: car.z, hx: p.hx, hz: p.hz });
  car.dir = loc.dir;
  car.t = loc.t;
  car.lane = LANE;
  retarget(state.path, car);
  state.mode = "flee";
  state.actMs = 0;
  emit(ctx, "fled");
}

/** The car has hit you from behind (or you have hit it): a hard enough bump kicks your car sideways. */
function onContact(ctx, car, p, v, a) {
  const { game, state } = ctx;
  if (state.mode !== "bump") return;
  const rel = car.speed - v;
  if (a < 0 && rel > KICK_MIN_REL) {
    const s = Math.random() < 0.5 ? -1 : 1;
    game.kickPlayer(s * clamp(rel * 0.05, 25, 90), s * clamp(rel * 0.004, 1.5, 6), 0);
  }
  emit(ctx, "bump", { speed: Math.max(0, rel) });
  ctx.log?.(`bumped you at ${Math.round(rel)}`);
  state.backoff = BACKOFF_MS;
  startTail(state, rand(WAIT_MIN + 1000, WAIT_MAX + 1000));
}

export default {
  id: "road_rage",
  name: "Road Rage",
  duration: 40,
  stack: "extend",           // triggered again while it runs: the time is added

  // Time was added: a car that was already leaving (the end was near) turns round and comes back for you.
  extend(ctx) {
    if (ctx.state.mode !== "leave") return;
    ctx.state.mode = "chase";
    ctx.state.actMs = 0;
    emit(ctx, "chase");
  },

  start(ctx) {
    const { state, game } = ctx;
    state.path = readPath(ctx);
    ensureAtlases();
    state.car = null;
    state.mode = "waiting";               // waiting -> chase -> tail -> bump | pass -> brake | block -> flee -> chase ... -> leave
    state.clock = 0;
    state.wait = 0;
    state.backoff = 0;
    state.actMs = 0;
    // a rocket (Griefer trollface) that blows up the car ends the effect
    ctx.engine.targets.provide(ctx.effect.id, () => (state.car ? [{
      key: state.car, x: state.car.x, z: state.car.z, hx: state.car.hx, hz: state.car.hz,
      halfLen: state.car.l / 2, halfWid: state.car.w / 2,
      hit: () => { emit(ctx, "destroyed"); ctx.engine.stopEffect(ctx.effect.id); },
    }] : []));
    if (state.path.length < 4 || !game.isRacing()) {
      ctx.log?.("no road for a road rage car");
      state.mode = "none";                // tick() ends the effect (the engine only lists it after start() returns)
    }
  },

  tick(ctx, dtMs) {
    const { bridge, game, state } = ctx;
    if (state.mode === "none") { ctx.engine.stopEffect(ctx.effect.id); return; }
    if (!game.isRacing()) return;
    const dt = Math.min(dtMs, 100) / 1000;
    const p = playerPose(ctx);
    const out = bridge.get(game.player("isCarOut")) === true;
    const path = state.path;
    state.clock += dtMs;

    if (state.mode === "waiting") {
      uploadAtlas(ctx);
      const made = spawn(ctx, p, rand(SPAWN_MIN, SPAWN_MAX));
      if (made === null) return;               // wait for the pictures
      if (!made) {
        ctx.log?.("no room for a road rage car");
        ctx.engine.stopEffect(ctx.effect.id);
      }
      return;
    }

    const car = state.car;
    readCar(ctx, car);
    const v = Math.max(0, p.vx * p.hx + p.vz * p.hz) * 12;     // your speed along your heading, units/s
    const rx = car.x - p.x, rz = car.z - p.z;
    const a = rx * p.hx + rz * p.hz;                           // the car ahead (+) / behind (-) you
    const l = -rx * p.hz + rz * p.hx;                          // ... and to your left (+)
    const dist = Math.hypot(rx, rz);
    state.actMs += dtMs;
    state.backoff = Math.max(0, state.backoff - dtMs);

    if (state.mode !== "leave" && ctx.remainingMs <= LEAVE_AT_MS) {
      state.mode = "leave";
      state.actMs = 0;
      emit(ctx, "leaving");
    }

    // lost it (you were put somewhere else): start again behind you
    if (!out && state.mode !== "leave" && (dist > RESPAWN_FAR || (a > NEAR && dist > NEAR * 2 && state.mode !== "flee"))) {
      spawn(ctx, p, SPAWN_MIN);
      return;
    }

    switch (state.mode) {
      case "chase": {
        car.speed = approach(car.speed, Math.max(MIN_SPEED, v + CHASE_CLOSING), ACCEL * dt);
        if (dist > NEAR) {
          drivePath(path, car, TURN_PATH, dt);
        } else {
          startTail(state, rand(WAIT_MIN * 0.6, WAIT_MAX * 0.6));
          emit(ctx, "tailgate");
        }
        break;
      }

      case "tail": {
        if (dist > NEAR * 1.6) { state.mode = "chase"; break; }
        const aT = -(TAIL_GAP + (state.backoff > 0 ? 500 : 0));
        follow(car, p, v, a, aT, Math.sin(state.clock * 0.001 * WEAVE_RATE) * WEAVE, dt);
        state.wait -= dtMs;
        if (state.wait <= 0 && !out && v > MIN_ATTACK_SPEED && Math.abs(a - aT) < 400) {
          const r = Math.random();
          state.actMs = 0;
          if (r < 0.4) {
            state.mode = "bump";
          } else {
            state.mode = "pass";
            state.kind = r < 0.7 ? "brake" : "block";
            state.side = laneOffset(path, p, locate(path, p)) < -700 ? 1 : -1;     // pass where there is more room
          }
        }
        break;
      }

      case "bump": {
        // aim at you and drive into your rear
        turnToward(car, p.x + p.hx * 200, p.z + p.hz * 200, TURN_NEAR, dt);
        car.speed = approach(car.speed, v + BUMP_CLOSING, ACCEL * dt);
        if (state.actMs > BUMP_MAX_MS || a > 0) startTail(state);
        break;
      }

      case "pass": {
        // overtake on the side, then cut in front of you
        const need = state.kind === "brake" ? BRAKE_GAP : BLOCK_GAP;
        const blend = clamp((need - a) / 700, 0, 1);
        follow(car, p, v, a, need, state.side * PASS_OFFSET * blend, dt);
        if (!out && a >= need - 100 && Math.abs(l) < 110) {
          state.mode = state.kind;
          state.actMs = 0;
          state.holdMs = 0;
          state.v0 = v;
          emit(ctx, state.kind === "brake" ? "brakecheck" : "block", { speed: v });
        } else if (state.actMs > PASS_MAX_MS || a < -TAIL_GAP * 3) {
          startTail(state);
        }
        break;
      }

      case "brake": {
        // slam the brakes right in front of you
        const floor = Math.max(250, BRAKE_FLOOR_SHARE * state.v0);
        car.speed = Math.max(floor, car.speed - BRAKE_DECEL * dt);
        const ta = a + 900;
        turnToward(car, p.x + p.hx * ta, p.z + p.hz * ta, TURN_NEAR, dt);   // straight in front of your nose
        if (car.speed <= floor) state.holdMs += dtMs;
        if (a < -200) startTail(state, rand(WAIT_MIN * 0.5, WAIT_MAX * 0.5));     // you got past it
        else if (state.holdMs > BRAKE_HOLD_MS || state.actMs > 4000) startFlee(ctx, p);
        break;
      }

      case "block": {
        // stay in front of your nose and slow down to a crawl
        const ramp = clamp((state.actMs - 800) / BLOCK_RAMP_MS, 0, 1);
        const base = v * (1 - (1 - BLOCK_CRAWL) * ramp);
        const tv = Math.max(150, base + clamp(KP * (BLOCK_GAP - a), -600, 600));
        car.speed = approach(car.speed, tv, (tv > car.speed ? ACCEL : BRAKE) * dt);
        const ta = Math.max(a, BLOCK_GAP) + 900;
        turnToward(car, p.x + p.hx * ta, p.z + p.hz * ta, TURN_NEAR, dt);
        if (a < -200) startTail(state, rand(WAIT_MIN * 0.5, WAIT_MAX * 0.5));
        else if (state.actMs > BLOCK_MS) startFlee(ctx, p);
        break;
      }

      case "flee": {
        // speed off ahead; when far enough away it comes back from behind
        const top = bridge.num(game.player("m_MaxVel"), 300) * 12;
        car.speed = approach(car.speed, Math.max(FLEE_MIN_SPEED, top * 1.25), FLEE_ACCEL * dt);
        drivePath(path, car, TURN_PATH, dt);
        if (a < -300) startTail(state, rand(WAIT_MIN * 0.5, WAIT_MAX * 0.5));
        else if (dist > FLEE_DROP || state.actMs > FLEE_MAX_MS) spawn(ctx, p, rand(SPAWN_MIN, SPAWN_MAX));
        if (state.mode === "chase") return;
        break;
      }

      case "leave": {
        ctx.durationMs += dtMs;                // the effect doesn't run out while the car is still around
        if (a > 0) {
          const top = bridge.num(game.player("m_MaxVel"), 300) * 12;
          car.speed = approach(car.speed, Math.max(FLEE_MIN_SPEED, top * 1.25), FLEE_ACCEL * dt);
          drivePath(path, car, TURN_PATH, dt);
        } else {
          car.speed = approach(car.speed, Math.max(0, v - 2500), BRAKE * dt);
          turnToward(car, p.x + p.hx * (a + 900) - p.hz * l, p.z + p.hz * (a + 900) + p.hx * l, TURN_NEAR, dt);
        }
        if (dist > LEAVE_END_DIST || state.actMs > LEAVE_MAX_MS) ctx.engine.stopEffect(ctx.effect.id);
        break;
      }
    }

    place(ctx, car);
    if (!out && collide(ctx, car, p)) onContact(ctx, car, p, v, a);
  },

  stop(ctx) {
    const { bridge, state } = ctx;
    ctx.engine.targets.withdraw(ctx.effect.id);
    if (state.car) bridge.call(`${PHYS}::dropTraffic`, [state.car.n]);
    state.car = null;
  },
};
