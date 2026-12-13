// Police Chase - like Road Rage, but the police only have one trick: the PIT manoeuvre. A police van spawns out of view behind you,
// catches up and tailgates you; after a random wait it pulls up alongside your rear quarter and then swings into it to spin you out.
//
// * The van (the textured police van with the flashing roof bar, police-van-prop.js) appears SPAWN_MIN..SPAWN_MAX units behind you
//   along the track's waypoint path, so it is out of view, and follows the road at your speed + CHASE_CLOSING. Within NEAR it
//   tailgates you, TAIL_GAP behind, weaving a little.
// * Then it picks the side of the road with more room and draws alongside ("align"): its nose at your rear wheel, PIT_LAT to the
//   side. After a moment it commits ("strike"): it holds its speed (it no longer matches yours) and steers into your rear quarter.
//     - You can avoid it by BRAKING or by SWERVING heavily. Alongside you the van brakes more gently than you do (ALIGN_BRAKE) and
//       can't keep up with a swerve, so it ends up past you or never lines up (it gives up after ALIGN_MAX_MS). Once it has
//       struck it holds its speed, so braking makes it shoot past (at the moment of contact its nose is beyond your middle, which is
//       only a side-swipe), and it can only turn so fast: it gives up when you are PIT_LAT * MISS_LAT away or the strike takes
//       longer than STRIKE_MAX_MS.
//     - If it hits you with its nose behind your middle (PIT_NOSE_MAX) the PIT works: your car is knocked sideways away from the
//       van and tipped straight over (game.kickPlayer with a roll kick, PIT_KICK_ROLL): a rollover with no spin and no drifting,
//       the tyres keep their normal grip. You are then held still for HOLD_MS (7 s: the van brakes to a stop beside you, the effect
//       doesn't run out meanwhile) with the pop-up "You cannot escape!". That pop-up is the violation for the flip (one penalty
//       point, violations.js): the usual flip message "Citizen, you are breaking the car!" is muted for this one.
//     - A double-decker bus is too heavy to be pitted: the van just bounces off.
//   A hit or a miss makes it drop back (further back after a successful PIT) and tailgate again; if it ended up in front of you it
//   speeds away and comes back from behind, as in Road Rage.
// * The effect ends by itself: when its time is up the van drops back (or drives off if it is ahead) and is removed when far away.
// * Collisions use the same code as Heavy Traffic (the test arena switches them off, so nothing is ever pitted there; nothing is
//   done while isCarOut). The engine fires `policechase` events ({ phase: "chase" | "tailgate" | "align" | "strike" | "pit" |
//   "deflected" | "missed" | "fled" | "released" | "leaving", ... }; a "pit" has `side`: -1 / 1 = your car was shoved to its left / right;
// "released" = the 7 s wait after a PIT is over: you are caught, the chase ends and the van leaves ("leaving" follows at once)).

import { readPath, playerPose, locate } from "../track.js";
import { clamp, approach, retarget, laneOffset, turnToward, drivePath, carBehind, follow } from "../chase.js";
import { ensureVanPixels, vanReady, createVan, placeVan, readVan, flashVan, dropVan } from "./police-van-prop.js";
import { collide } from "./heavy-traffic.js";

const ID = "police_chase";
const PHYS = "chaosmod.CarPhysics";
const SPAWN_MIN = 9000, SPAWN_MAX = 11000;    // the van starts this far behind you (along the path)
const RESPAWN_FAR = 26000;                    // lost it (you were put somewhere else): start again behind you
const LANE = -660;                            // chase lane, sideways from the path (+ = left), see heavy-traffic.js
const MIN_SPEED = 2000, CHASE_CLOSING = 1400; // units/s: it catches up at your speed + this (at least MIN_SPEED)
const ACCEL = 5000, BRAKE = 7000;             // units/s^2
const TURN_PATH = 1.2, TURN_NEAR = 2.4;       // rad/s turn rates (following the path / aiming at you)
const NEAR = 3500;                            // closer than this it aims at you instead of following the path
const TAIL_GAP = 430;                         // how far behind you it tailgates (centre to centre)
const WEAVE = 110, WEAVE_RATE = 1.3;          // tailgating: it sways this far sideways, rad/s
const WAIT_MIN = 1500, WAIT_MAX = 4200;       // ms between its attacks
const MIN_ATTACK_SPEED = 900;                 // units/s: it doesn't bother you while you crawl
const BACKOFF_MS = 1200, BACKOFF_GAP = 500;   // after a missed / deflected PIT it hangs this much further back for this long

// The PIT. The van is 410 long and 148 wide, your car 300 x 140 (collide() works with half sizes + the other car's).
const VAN_HALF_LEN = 205;
const PIT_A = -270;                           // aligned: the van's centre this far along your heading (nose a little behind your middle)
const PIT_LAT = 330;                          // ... and this far to the side (centres; contact is at ~145)
const ALIGN_BLEND_FROM = 1100, ALIGN_BLEND_LEN = 500;   // it slides over to the side while closing from this far behind
const ALIGN_TOL_A = 130, ALIGN_TOL_L = 90, ALIGN_HOLD_MS = 500, ALIGN_MAX_MS = 5000;
const ALIGN_BRAKE = 3500;                     // units/s^2: alongside you it brakes more gently than you can, so a hard brake sends it past
const STRIKE_TURN = 0.6;                      // rad/s: how fast it can swing into you
const STRIKE_AIM = 100;                       // it aims this far behind your middle (your rear quarter)
const STRIKE_MAX_MS = 1500;
const MISS_LAT = 2.4, MISS_AHEAD = 350;       // gives up when you are PIT_LAT * MISS_LAT away, or its nose is this far past your middle
const PIT_NOSE_MAX = 60;                      // contact with its nose at most this far ahead of your middle is a PIT
const PIT_KICK_LAT = 70, PIT_KICK_ROLL = 70;  // the shove: sideways speed (units/tick) and roll speed (deg/tick; 70 always tips it over)
const HOLD_MS = 7000;                         // after a PIT you are held still this long ("You cannot escape!")
const HOLD_DAMP_MS = 700, HOLD_TAU = 0.2;     // ... first the car's speed dies away (s), then it is held at 0
const PIT_MESSAGE = "You cannot escape!";
const FLEE_MIN_SPEED = 4500, FLEE_ACCEL = 3600, FLEE_DROP = 14000, FLEE_MAX_MS = 8000;
const LEAVE_AT_MS = 1000, LEAVE_END_DIST = 12000, LEAVE_MAX_MS = 9000;

const rand = (lo, hi) => lo + Math.random() * (hi - lo);

function emit(ctx, phase, extra) {
  ctx.engine.dispatchEvent(new CustomEvent("policechase", { detail: { phase, ...extra } }));
}

const isBus = (ctx) => ctx.engine.active.some((a) => a.effect.id === "double_decker_bus");

/** Puts the van `dist` units behind the player, driving the same way (creates the meshes the first time). False if no room. */
function spawn(ctx, p, dist) {
  const { state } = ctx;
  const car = carBehind(state.path, p, dist, LANE);
  if (!car) return false;
  car.speed = Math.max(MIN_SPEED, Math.hypot(p.vx, p.vz) * 12);
  if (state.car) {
    Object.assign(state.car, car);
  } else {
    if (!createVan(ctx, car)) return false;
    state.car = car;
  }
  state.mode = "chase";
  placeVan(ctx, state.car, true);
  emit(ctx, "chase");
  return true;
}

function startTail(state, waitMs = rand(WAIT_MIN, WAIT_MAX), backMs = 0, backGap = BACKOFF_GAP) {
  state.mode = "tail";
  state.wait = waitMs;
  state.backoff = backMs;
  state.backGap = backGap;
}

function startFlee(ctx, p) {
  const { state } = ctx;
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

/**
 * The PIT worked: knock the car away from the van and tip it over (no spin, no slipping), then keep you waiting HOLD_MS. The flip
 * is reported as one violation with the message "You cannot escape!" (violations.js; the usual flip message is muted).
 */
function pit(ctx, side) {
  const { engine, game, state } = ctx;
  // side > 0: the van is on your left, so you are shoved to the right (kickPlayer: + = right)
  // the roll has the sign of the sideways shove (the car leans over its outer wheels, as in the physics' own bump rollover)
  game.kickPlayer(side * PIT_KICK_LAT, 0, side * PIT_KICK_ROLL);
  engine.violations.muteFlip();
  engine.violations.report("pit", PIT_MESSAGE, HOLD_MS);
  state.mode = "hold";
  state.actMs = 0;
  state.holdMs = 0;
  emit(ctx, "pit", { side });
  ctx.log?.("pitted you");
}

/** The van has hit you. In a strike that is a PIT unless it came in too far forward or you are a bus. */
function onContact(ctx, p, a, l) {
  const { state } = ctx;
  if (state.mode !== "strike") return;
  if (isBus(ctx)) {
    emit(ctx, "deflected", { reason: "bus" });
    ctx.log?.("bounced off the bus");
    startTail(state, rand(WAIT_MIN + 500, WAIT_MAX + 500), BACKOFF_MS);
  } else if (a + VAN_HALF_LEN > PIT_NOSE_MAX) {
    emit(ctx, "missed", { reason: "braked" });
    startTail(state, rand(WAIT_MIN + 500, WAIT_MAX + 500), BACKOFF_MS);
  } else {
    pit(ctx, l >= 0 ? 1 : -1);               // -> mode "hold"; the tailgating starts again when you are let go
  }
}

export default {
  id: ID,
  name: "Police Chase",
  duration: 45,
  stack: "extend",           // triggered again while it runs: the time is added

  // Time was added: a van that was already leaving (the end was near, or you were let go) turns round and comes back for you.
  extend(ctx) {
    if (ctx.state.mode !== "leave") return;
    ctx.state.mode = "chase";
    ctx.state.actMs = 0;
    emit(ctx, "chase");
  },

  start(ctx) {
    const { state, game } = ctx;
    state.path = readPath(ctx);
    state.car = null;
    state.mode = "waiting";               // waiting -> chase -> tail -> align -> strike -> tail ... | flee -> chase ... -> leave
    state.clock = 0;
    state.wait = 0;
    state.backoff = 0;
    state.backGap = BACKOFF_GAP;
    state.actMs = 0;
    ensureVanPixels();
    // a rocket (Griefer trollface) that blows up the van ends the chase
    ctx.engine.targets.provide(ID, () => (state.car ? [{
      key: state.car, x: state.car.x, z: state.car.z, hx: state.car.hx, hz: state.car.hz,
      halfLen: state.car.l / 2, halfWid: state.car.w / 2,
      hit: () => { emit(ctx, "destroyed"); ctx.engine.stopEffect(ID); },
    }] : []));
    if (state.path.length < 4 || !game.isRacing()) {
      ctx.log?.("no road for a police van");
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
      if (!vanReady()) return;            // the picture is still loading
      if (!spawn(ctx, p, rand(SPAWN_MIN, SPAWN_MAX))) {
        ctx.log?.("no room for a police van");
        ctx.engine.stopEffect(ctx.effect.id);
      }
      return;
    }

    const car = state.car;
    readVan(ctx, car);
    const v = Math.max(0, p.vx * p.hx + p.vz * p.hz) * 12;     // your speed along your heading, units/s
    const rx = car.x - p.x, rz = car.z - p.z;
    const a = rx * p.hx + rz * p.hz;                           // the van ahead (+) / behind (-) you
    const l = -rx * p.hz + rz * p.hx;                          // ... and to your left (+)
    const dist = Math.hypot(rx, rz);
    state.actMs += dtMs;
    state.backoff = Math.max(0, state.backoff - dtMs);

    if (state.mode !== "leave" && state.mode !== "hold" && ctx.remainingMs <= LEAVE_AT_MS) {
      state.mode = "leave";
      state.actMs = 0;
      emit(ctx, "leaving");
    }

    // lost it (you were put somewhere else): start again behind you
    if (!out && state.mode !== "leave" && state.mode !== "hold" && (dist > RESPAWN_FAR || (a > NEAR && dist > NEAR * 2 && state.mode !== "flee"))) {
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
        if (a > 0) { startFlee(ctx, p); break; }               // it ended up in front of you: don't brake in front of your nose
        if (dist > NEAR * 1.6) { state.mode = "chase"; break; }
        const aT = -(TAIL_GAP + (state.backoff > 0 ? state.backGap : 0));
        follow(car, p, v, a, aT, Math.sin(state.clock * 0.001 * WEAVE_RATE) * WEAVE, dt);
        state.wait -= dtMs;
        const flipped = bridge.num(`${PHYS}::player.over`, 0) > 0;
        if (state.wait <= 0 && !out && !flipped && v > MIN_ATTACK_SPEED && Math.abs(a - aT) < 400) {
          state.mode = "align";
          state.actMs = 0;
          state.holdMs = 0;
          state.side = laneOffset(path, p, locate(path, p)) < -700 ? 1 : -1;     // pull alongside where there is more room
          emit(ctx, "align", { side: state.side });
        }
        break;
      }

      case "align": {
        // draw alongside your rear quarter
        const blend = clamp((a + ALIGN_BLEND_FROM) / ALIGN_BLEND_LEN, 0, 1);
        follow(car, p, v, a, PIT_A, state.side * PIT_LAT * blend, dt, ALIGN_BRAKE);
        const ready = Math.abs(a - PIT_A) < ALIGN_TOL_A && Math.abs(l - state.side * PIT_LAT) < ALIGN_TOL_L;
        state.holdMs = ready ? state.holdMs + dtMs : 0;
        if (!out && state.holdMs >= ALIGN_HOLD_MS && v > MIN_ATTACK_SPEED) {
          state.mode = "strike";
          state.actMs = 0;
          state.strikeSpeed = Math.max(car.speed, v);
          emit(ctx, "strike", { speed: v });
        } else if (out || v <= MIN_ATTACK_SPEED || state.actMs > ALIGN_MAX_MS || a > 0) {
          if (!out) emit(ctx, "missed", { reason: "evaded" });
          if (a > -100) startFlee(ctx, p);                       // it has shot past you
          else startTail(state, rand(WAIT_MIN * 0.5, WAIT_MAX * 0.5));
        }
        break;
      }

      case "strike": {
        // swing into your rear quarter at a fixed speed: braking lets it shoot past, a heavy swerve takes you out of reach
        state.strikeSpeed = Math.max(state.strikeSpeed, v);
        car.speed = approach(car.speed, state.strikeSpeed, ACCEL * dt);
        turnToward(car, p.x - p.hx * STRIKE_AIM, p.z - p.hz * STRIKE_AIM, STRIKE_TURN, dt);
        if (out || state.actMs > STRIKE_MAX_MS || a + VAN_HALF_LEN > PIT_NOSE_MAX + MISS_AHEAD || Math.abs(l) > PIT_LAT * MISS_LAT) {
          const reason = a + VAN_HALF_LEN > PIT_NOSE_MAX + MISS_AHEAD ? "braked" : Math.abs(l) > PIT_LAT * MISS_LAT ? "swerved" : "timeout";
          if (!out) emit(ctx, "missed", { reason });
          if (a > -100) startFlee(ctx, p);                       // it has shot past you
          else startTail(state, rand(WAIT_MIN + 500, WAIT_MAX + 500), BACKOFF_MS);
        }
        break;
      }

      case "hold": {
        // you have been pitted: held still while the van brakes to a stop next to you; the effect doesn't run out meanwhile
        state.holdMs += dtMs;
        ctx.durationMs += dtMs;
        const k = state.holdMs > HOLD_DAMP_MS ? 0 : Math.exp(-dt / HOLD_TAU);
        if (!out) game.setPlayerVelocity(p.vx * k, p.vz * k);
        car.speed = approach(car.speed, 0, BRAKE * dt);
        if (state.holdMs >= HOLD_MS) {
          // caught: the chase is over, the van drops back and the effect ends when it is far away
          emit(ctx, "released");
          state.mode = "leave";
          state.actMs = 0;
          emit(ctx, "leaving");
        }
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
        ctx.durationMs += dtMs;                // the effect doesn't run out while the van is still around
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

    placeVan(ctx, car);
    flashVan(ctx, car, dtMs);
    if (!out && collide(ctx, car, p)) onContact(ctx, p, a, l);
  },

  stop(ctx) {
    if (ctx.state.mode === "hold") ctx.game.hideGuide();       // stopped in the middle of the wait (e.g. the rocket got the van)
    ctx.engine.targets.withdraw(ID);
    dropVan(ctx, ctx.state.car);
    ctx.state.car = null;
  },
};
