// Traffic stop - a police van comes up behind you, overtakes, cuts in front and brakes; your car is forced to a
// halt and the officers take a bribe out of your tank. Then the van drives off and you are free to go.
//
// * The van (the textured police van of the Military Checkpoint, spawnTexProp) appears SPAWN_MIN..SPAWN_MAX units
//   behind you along the track's waypoint path, so it is out of view (the camera looks forward). It follows the path
//   in the middle lane, like Heavy Traffic cars do, at your speed + CLOSING (at least MIN_SPEED).
// * Within NEAR units it aims at you directly: it passes on the side of the road with more room, and once it is far
//   enough ahead (NEED, worked out from both speeds so the two cars end up FINAL_GAP apart) it cuts in front of you.
//   From then on you are forced to stop: the car's velocity is damped to nothing (TAU_PLAYER) and held at 0 whatever
//   the throttle does, while the van brakes (TAU_POLICE) and settles FINAL_GAP ahead of you.
// * The only message is the game's policewoman pop-up (chaos.game.showGuide), as in the Military Checkpoint.
// * The bribe: BRIBE_SHARE of the tank's capacity is taken from the oil gauge. It is "electricity" while Electric
//   Vehicle is on (the same gauge: the battery), otherwise "oil". The engine fires a `policestop` event
//   ({ phase: "stopped" | "paid" | "left", currency, amount }).
// * Then the van drives away along the road, faster than you can, and the effect ends once it is far away.
// * Nothing is done while the game is putting the car back on the track (isCarOut). The test arena doesn't matter:
//   the stop is forced.

import { readPath, playerPose, locate } from "../track.js";
import { clamp, approach, retarget, laneOffset, turnToward, drivePath as followPath, carBehind } from "../chase.js";
import { ensureVanPixels, vanReady, createVan, placeVan, readVan, flashVan, dropVan } from "./police-van-prop.js";

export const GUIDE_WARNING = 3;               // RGuideWindow.WRONG: the policewoman holding up a warning (the Military Checkpoint's runners use it too)
const SPAWN_MIN = 9000, SPAWN_MAX = 11000;    // the van starts this far behind you (along the path)
const RESPAWN_FAR = 26000;                    // lost it (you were put somewhere else): start again behind you
const LANE = -660;                            // chase lane, sideways from the path (+ = left), see heavy-traffic.js
const MIN_SPEED = 2000, CLOSING = 1100;       // units/s: the van's speed is yours + CLOSING
const ACCEL = 5000;                           // units/s^2 the van speeds up with
const TURN_PATH = 1.2, TURN_NEAR = 2.4;       // rad/s turn rates (following the path / aiming at you)
const NEAR = 3500;                            // closer than this the van aims at you instead of following the path
const PASS_OFFSET = 340;                      // sideways distance while overtaking (the cars are ~140 wide)
const FINAL_GAP = 480;                        // the van stops this far ahead of you (centre to centre; the vans are ~410 long)
const NEED_MIN = 550, NEED_MAX = 2500;        // how far ahead it must be before it cuts in
export const TAU_PLAYER = 0.2; const TAU_POLICE = 0.15;    // s: how quickly the car / the van lose their speed
const STOP_EXTRA_S = 0.12;                    // the game's throttle fights the braking a little: the car runs this much longer
export const HOLD_AFTER_MS = 700;             // from then on your car is held at 0
const SETTLE_SPEED = 700;                     // units/s the van creeps into its final spot with
export const PAY_AT_MS = 2300, RELEASE_MS = 4300;    // from the start of the stop
const BRIBE_SHARE = 0.2;                      // of the tank's capacity
const DEPART_MIN_SPEED = 4500, DEPART_ACCEL = 3600;
const DEPART_DROP = 14000, DEPART_MAX_MS = 16000;

const drivePath = (path, car, dt) => followPath(path, car, TURN_PATH, dt);

/** Puts the van `dist` units behind the player on the path, driving the same way. Returns false if there is no room. */
function spawnVan(ctx, p, dist) {
  const { state } = ctx;
  const car = carBehind(state.path, p, dist, LANE);
  if (!car) return false;
  car.speed = Math.max(MIN_SPEED, Math.hypot(p.vx, p.vz) * 12);
  if (state.car) {
    Object.assign(state.car, car);
    return true;
  }
  if (!createVan(ctx, car)) return false;
  state.car = car;
  return true;
}

/** What the car runs on: the battery while Chinese import is on, otherwise oil. */
export function currency(ctx) {
  return ctx.engine.active.some((a) => a.effect.id === "electric_vehicle") ? "electricity" : "oil";
}

function beginStop(ctx) {
  const { engine, game, state } = ctx;
  state.phase = "stop";
  state.stop = { ms: 0, paid: false, currency: currency(ctx), amount: 0 };
  game.showGuide(GUIDE_WARNING, "Police! Pull over!\rPapers, please.");     // \r = new line; the pop-up text box fits two short lines
  ctx.log?.("forced stop");
  engine.dispatchEvent(new CustomEvent("policestop", { detail: { phase: "stopped", currency: state.stop.currency } }));
}

/** Takes the bribe out of the tank; `ctx.state.stop` = { paid, currency, amount } (the Military Checkpoint's runners do the same). */
export function payBribe(ctx) {
  const { engine, game, state } = ctx;
  const s = state.stop;
  s.paid = true;
  const fuel = game.getFuel() ?? 0;
  const amount = Math.max(0, Math.min(Math.round(BRIBE_SHARE * game.getMaxFuel()), Math.floor((fuel - 1) * 0.9)));
  s.amount = amount;
  if (amount >= 10) {
    game.setFuel(fuel - amount);
    game.showGuide(GUIDE_WARNING, `${amount} ${s.currency}..\rMove along.`);
  } else {
    game.showGuide(GUIDE_WARNING, "Move along.");
  }
  ctx.log?.(`bribe: ${amount} ${s.currency}`);
  engine.dispatchEvent(new CustomEvent("policestop", { detail: { phase: "paid", currency: s.currency, amount } }));
}

function release(ctx, p) {
  const { engine, game, state } = ctx;
  const path = state.path, car = state.car;
  game.hideGuide();
  const loc = locate(path, { x: car.x, z: car.z, hx: p.hx, hz: p.hz });
  car.dir = loc.dir;
  car.t = loc.t;
  car.lane = LANE;
  retarget(path, car);
  state.phase = "depart";
  state.departMs = 0;
  engine.dispatchEvent(new CustomEvent("policestop", { detail: { phase: "left" } }));
}

export default {
  id: "forced_police_stop",
  name: "Traffic stop",
  duration: 60,

  start(ctx) {
    const { state, game } = ctx;
    state.path = readPath(ctx);
    state.car = null;
    state.phase = "waiting";              // waiting -> chase -> stop -> depart
    state.stop = null;
    state.side = 1;
    state.near = false;
    ensureVanPixels();
    // a rocket (Griefer trollface) that blows up the van ends the stop: you are free to go at once
    ctx.engine.targets.provide(ctx.effect.id, () => (state.car ? [{
      key: state.car, x: state.car.x, z: state.car.z, hx: state.car.hx, hz: state.car.hz,
      halfLen: state.car.l / 2, halfWid: state.car.w / 2,
      hit: () => { ctx.engine.dispatchEvent(new CustomEvent("policestop", { detail: { phase: "destroyed" } })); ctx.engine.stopEffect(ctx.effect.id); },
    }] : []));
    if (state.path.length < 4 || !game.isRacing()) {
      ctx.log?.("no road for a police van");
      state.phase = "none";               // tick() ends the effect (the engine only lists it after start() returns)
    }
  },

  tick(ctx, dtMs) {
    const { bridge, game, state } = ctx;
    if (state.phase === "none") { ctx.engine.stopEffect(ctx.effect.id); return; }
    if (!game.isRacing()) return;
    const dt = Math.min(dtMs, 100) / 1000;
    const p = playerPose(ctx);
    const out = bridge.get(game.player("isCarOut")) === true;
    const path = state.path;

    if (state.phase === "waiting") {
      if (!vanReady()) return;             // the picture is still loading
      if (!spawnVan(ctx, p, SPAWN_MIN + Math.random() * (SPAWN_MAX - SPAWN_MIN))) {
        ctx.log?.("no room for a police van");
        ctx.engine.stopEffect(ctx.effect.id);
        return;
      }
      state.phase = "chase";
      placeVan(ctx, state.car, true);
      return;
    }

    const car = state.car;
    readVan(ctx, car);
    const v = Math.max(0, p.vx * p.hx + p.vz * p.hz) * 12;     // the player's speed along its heading, units/s
    const rx = car.x - p.x, rz = car.z - p.z;
    const a = rx * p.hx + rz * p.hz;                           // the van ahead (+) / behind (-) you
    const l = -rx * p.hz + rz * p.hx;                          // ... and to your left (+)
    const dist = Math.hypot(rx, rz);

    if (state.phase === "chase") {
      // lost it (you were put somewhere else): start again behind you
      if (!out && (dist > RESPAWN_FAR || (a > NEAR && dist > NEAR * 2))) {
        if (spawnVan(ctx, p, SPAWN_MIN)) { state.near = false; placeVan(ctx, car, true); }
        return;
      }
      car.speed = approach(car.speed, Math.max(MIN_SPEED, v + CLOSING), ACCEL * dt);
      if (dist > NEAR) {
        state.near = false;
        drivePath(path, car, dt);
      } else {
        if (!state.near) {
          // pass on the side of the road with more room (the player's lane tells which)
          state.near = true;
          state.side = laneOffset(path, p, locate(path, p)) < -700 ? 1 : -1;
        }
        const need = clamp(FINAL_GAP + v * (TAU_PLAYER + STOP_EXTRA_S) - car.speed * TAU_POLICE, NEED_MIN, NEED_MAX);
        const blend = clamp((need - a) / 700, 0, 1);           // moves over in front of you as it gets there
        const tl = state.side * PASS_OFFSET * blend, ta = a + 1200;
        turnToward(car, p.x + p.hx * ta - p.hz * tl, p.z + p.hz * ta + p.hx * tl, TURN_NEAR, dt);
        if (!out && a >= need && (Math.abs(l) < 120 || a >= need + 1500)) beginStop(ctx);
      }
      placeVan(ctx, car);
      flashVan(ctx, state.car, dtMs);
      return;
    }

    if (state.phase === "stop") {
      const s = state.stop;
      s.ms += dtMs;
      ctx.durationMs += dtMs;                                   // the effect doesn't run out in the middle of the stop
      // you: forced to a halt, held there whatever the throttle does
      const k = s.ms > HOLD_AFTER_MS ? 0 : Math.exp(-dt / TAU_PLAYER);
      if (!out) game.setPlayerVelocity(p.vx * k, p.vz * k);
      // the van: brakes, then creeps into its spot straight ahead of you
      let teleport = false;
      if (s.ms <= HOLD_AFTER_MS) {
        car.speed = car.speed * Math.exp(-dt / TAU_POLICE);
        if (car.speed < 150) car.speed = 0;
        const ta = a + 900;
        turnToward(car, p.x + p.hx * ta, p.z + p.hz * ta, TURN_NEAR, dt);
        // it never lets you run into its tail: if you are still rolling it keeps FINAL_GAP ahead
        const gap = (car.x - p.x) * p.hx + (car.z - p.z) * p.hz;
        if (gap < FINAL_GAP) { car.x += p.hx * (FINAL_GAP - gap); car.z += p.hz * (FINAL_GAP - gap); teleport = true; }
      } else {
        car.speed = 0;                       // from here on it is moved by hand
        const sx = p.x + p.hx * FINAL_GAP, sz = p.z + p.hz * FINAL_GAP;
        const d = Math.hypot(sx - car.x, sz - car.z);
        if (d > 0.01) {
          const step = Math.min(d, SETTLE_SPEED * dt);
          car.x += (sx - car.x) / d * step;
          car.z += (sz - car.z) / d * step;
          teleport = true;
        }
        turnToward(car, car.x + p.hx * 100, car.z + p.hz * 100, 2, dt);
      }
      placeVan(ctx, car, teleport);
      flashVan(ctx, state.car, dtMs);
      if (!s.paid && s.ms >= PAY_AT_MS) payBribe(ctx);
      if (s.ms >= RELEASE_MS) release(ctx, p);
      return;
    }

    if (state.phase === "depart") {
      state.departMs += dtMs;
      ctx.durationMs += dtMs;
      const top = bridge.num(game.player("m_MaxVel"), 300) * 12;
      car.speed = approach(car.speed, Math.max(DEPART_MIN_SPEED, top * 1.25), DEPART_ACCEL * dt);
      drivePath(path, car, dt);
      placeVan(ctx, car);
      flashVan(ctx, state.car, dtMs);
      if (dist > DEPART_DROP || state.departMs > DEPART_MAX_MS) ctx.engine.stopEffect(ctx.effect.id);
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    ctx.engine.targets.withdraw(ctx.effect.id);
    if (state.phase === "stop") game.hideGuide();
    dropVan(ctx, state.car);
    state.car = null;
  },
};
