// Griefer trollface - a stick man with an RPG-7 (the Monument's stick man with a different face, assault-model.js) stands on the verge of the road ahead,
// swings the launcher down at you and fires.
//
// * An attack: the man appears ATTACK_MIN..ATTACK_MAX units ahead (along the track's waypoint path, so it works round bends) on a random side
//   of the road, launcher on his shoulder, and turns to watch you come. At a random moment (when you are a random FIRE_DIST_MIN..MAX away,
//   counting the time it takes him to aim) he brings the launcher down onto you (RAISE_S), holds it on you for a random time, and fires: sound, back-blast, a rocket that flies in a straight
//   line at ROCKET_SPEED, leaving a smoke trail.
// * He leads the shot: the rocket is aimed at where you will be if you keep your speed and heading. So you can dodge it, by swerving, braking or
//   speeding up, and only a car that carries on as it was hit.
// * A rocket that touches a car explodes - sound, fireball, smoke. It can be YOUR car or any other vehicle an effect has registered
//   (targets.js): the Heavy Traffic cars, the Road Rage car, the police van of Police Chase and of Traffic stop.
//     - Your car blows up: a bigger fireball, the wheels fly off, the body is gone and the car is halted for WRECK_MS; then it is put back on
//       the track (ReturnToTrack). That is one violation ("Quit fooling around!", violations.js). It is not flipped. The test arena
//       leaves the car alone (the explosion still happens).
//     - Another vehicle blows up and is gone. If it was the point of its effect (Road Rage, Police Chase, Traffic stop - which lets
//       you go at once) that effect ends; Heavy Traffic carries on without that car.
//   A rocket that misses explodes where it lands; any explosion within BLAST_R of your car (not a direct hit) shoves it. Nothing is
//   done to your car while isCarOut. The rocket hits whichever vehicle it reaches first.
// * After the shot he lowers the launcher and stays where he is until you are past; then, after RELOAD_MIN..RELOAD_MAX, another attacker
//   appears ahead (the same meshes are reused). No new attack starts in the last NO_NEW_ATTACK_MS of the effect, and an attack that
//   has begun is always played to its end.
// * The engine fires `assault` events ({ phase: "spawn" | "aim" | "fire" | "hit" (your car) | "destroyed" (another vehicle, `owner` = its effect) | "near" | "miss" }).
//
// Meshes (all game props): the man's poses, head, launcher and rocket (Gunman, assault-model.js), a flame behind the rocket and one for the
// back-blast, a core and a shell for the fireball, and a pool of smoke puffs (trail, back-blast, explosion).

import { readPath, playerPose, locate, frameAt, worldAt } from "../track.js";
import { sounds } from "../sound.js";
import { Gunman, SCALE, POSE, loadGunmanHead, loadRpg } from "./assault-model.js";
import {
  rad2deg, rand, clamp, setProp as set, heightAt, CAR_H, spawnFx, dropFx, emitPuff, updatePuffs, placeFlame, launchRocket, flyRocket, haltRocket,
  stepExplosion, wreckStep, endWreck,
} from "./rocket-fx.js";

const ID = "assault";

const ATTACK_MIN = 12000, ATTACK_MAX = 15000;  // the man appears this far ahead (along the path): far, so he is seen long before he fires (he is SCALE times life size)
const VERGE_LAT = [-1560, 1460];               // sideways from the path (+ = the player's left): just outside the road edges (-1350 .. 1250), see military-checkpoint.js
const FIRE_DIST_MIN = 2800, FIRE_DIST_MAX = 8000;   // he fires when you are a random distance in this range away (picked per attack)
const RAISE_S = 0.9;                           // swinging the launcher down ...
const AIM_HOLD_MIN = 0.25, AIM_HOLD_MAX = 1.3; // ... then holding it on you for a random time in this range
const IMPATIENT_MS = 8000, IMPATIENT_DIST = 9000;   // you are stopped out of his range: he fires anyway after this long, if you are within this
const FIRE_HOLD_S = 0.55, LOWER_S = 0.8;       // recoil pose, then lowering the launcher
const TURN_WATCH = 2.2, TURN_AIM = 5;          // rad/s: how fast he turns to watch you / to aim
const ROCKET_SPEED = 4200;                     // units/s (the car's top speed is 3600)
const LEAD_MAX_S = 3;
const ACCEL_WINDOW_MS = 500, ACCEL_MAX = 3000;  // the car's acceleration is read from its velocity over about this long (and capped)
const MAX_PITCH = 0.3;                         // rad: how far he can tilt the launcher up or down
const FLIGHT_EXTRA = 2500;                     // a rocket explodes this far beyond where it was aimed (or after 5 s, rocket-fx.js)
const TRAIL_MS = 40;
const RELOAD_MIN = 4000, RELOAD_MAX = 7000;
const FIRST_DELAY = 400;
const NO_NEW_ATTACK_MS = 8000;
const DONE_BEHIND = 3000, DONE_FAR = 16000, DONE_MAX_MS = 14000;   // after the shot: gone once you are this far past / away / after this long

let loading = null;                            // { head, rpg, error } - shared by every activation
function ensureAssets() {
  if (loading) return loading;
  loading = { head: null, rpg: null, error: null };
  loadGunmanHead().then((h) => { loading.head = h; }, (e) => { loading.error = e; console.warn("[chaos] gunman head:", e); });
  loadRpg().then((r) => { loading.rpg = r; }, (e) => { loading.error = e; console.warn("[chaos] rpg:", e); });
  return loading;
}

const turnTo = (cur, target, step) => {
  let d = ((target - cur + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return cur + clamp(d, -step, step);
};

// -- the shot ---------------------------------------------------------------------------------------------------------------------
/** The car's acceleration (units/s^2) from its velocity a few hundred ms ago (state.vhist is filled every frame by tick()). */
function carAccel(ctx, p) {
  const h = ctx.state.vhist;
  const vx = p.vx * 12, vz = p.vz * 12;
  const old = h.find((e) => ctx.elapsedMs - e.t >= ACCEL_WINDOW_MS / 2);       // the oldest sample (they are in order) that is old enough
  if (!old) return { x: 0, z: 0 };
  const dt = (ctx.elapsedMs - old.t) / 1000;
  return { x: clamp((vx - old.vx) / dt, -ACCEL_MAX, ACCEL_MAX), z: clamp((vz - old.vz) / dt, -ACCEL_MAX, ACCEL_MAX) };
}

/**
 * Where the rocket must be aimed from `m` ({x, y, z}) so that it meets the car, if the car carries on as it is: its velocity, plus
 * the acceleration it has now until it reaches its top speed. { x, y, z, T } (T = seconds): the car is predicted at p + v T + a T^2 / 2 and
 * T is the first moment the rocket (ROCKET_SPEED * T from the muzzle) can be there.
 */
function leadPoint(ctx, m, p) {
  const { bridge, game } = ctx;
  const gy = heightAt(ctx, p.x, p.z) + CAR_H;
  const vx = p.vx * 12, vz = p.vz * 12;                                   // units per second
  const acc = carAccel(ctx, p);
  const speed = Math.hypot(vx, vz), top = Math.max(speed, bridge.num(game.player("m_MaxVel"), 300) * 12);
  const par = speed > 1 ? (acc.x * vx + acc.z * vz) / speed : 0;           // acceleration along the heading
  const tCap = par > 1 ? Math.max(0, (top - speed) / par) : Infinity;     // after this it has reached its top speed
  const at = (T) => {
    const te = Math.min(T, tCap);
    return { x: p.x + vx * T + 0.5 * acc.x * te * te + acc.x * te * (T - te), z: p.z + vz * T + 0.5 * acc.z * te * te + acc.z * te * (T - te) };
  };
  const gap = (T) => { const c = at(T); return Math.hypot(c.x - m.x, gy - m.y, c.z - m.z) - ROCKET_SPEED * T; };   // > 0: the rocket is not there yet
  let T = Math.hypot(p.x - m.x, gy - m.y, p.z - m.z) / ROCKET_SPEED;       // (no solution: aim at where the car is)
  const STEP = 0.025;
  for (let t = STEP; t <= LEAD_MAX_S; t += STEP) {
    if (gap(t) <= 0) {
      let lo = t - STEP, hi = t;
      for (let i = 0; i < 12; i++) { const mid = (lo + hi) / 2; if (gap(mid) > 0) lo = mid; else hi = mid; }
      T = hi;
      break;
    }
  }
  const c = at(T);
  return { x: c.x, y: gy, z: c.z, T };
}

function fire(ctx, p) {
  const { state } = ctx;
  const gm = state.gm, fx = state.fx;
  const piv = gm.pivot;
  const yaw = state.yaw, pitch = piv.pitch;
  const n = gm.releaseRocket();
  const { dir } = launchRocket(ctx, n, piv, yaw, pitch, ROCKET_SPEED, state.aimRange + FLIGHT_EXTRA, [fx.rocketFlame], ID, { car: p });
  // the flame behind it moves with it, by the game's tick (written by the page every frame, it lagged behind the rocket on some frames)
  const tail = 18 * SCALE;
  placeFlame(ctx, fx.rocketFlame, piv.x + dir.x * tail, piv.y + dir.y * tail, piv.z + dir.z * tail, yaw, pitch, SCALE);
  ctx.game.setMeshVelocity(1, fx.rocketFlame, dir.x * ROCKET_SPEED, dir.z * ROCKET_SPEED);
  // the back-blast: a short flame out of the rear of the tube, and smoke
  placeFlame(ctx, fx.blast, piv.x + dir.x * 26 * SCALE, piv.y + dir.y * 26 * SCALE, piv.z + dir.z * 26 * SCALE, yaw, pitch, 2.6 * SCALE);
  state.blastMs = 140;
  for (let i = 0; i < 4; i++) {
    const back = (40 + i * 30) * SCALE;
    emitPuff(ctx, piv.x + dir.x * back + rand(-14, 14), piv.y + dir.y * back - 8, piv.z + dir.z * back + rand(-14, 14), (38 + i * 6) * SCALE, 900 + i * 150, 18, 1.8);
  }
  sounds.play("rpg_fire", { gain: 0.9 });
  ctx.engine.dispatchEvent(new CustomEvent("assault", { detail: { phase: "fire" } }));
}

const HIT = { event: "assault", kind: "rpg", text: "Quit fooling around!" };

/** Flies the rocket one frame (flame and smoke trail behind it); rocket-fx.js does the hit test and the explosion. */
function stepRocket(ctx, dt, p, out) {
  const fx = ctx.state.fx;
  flyRocket(ctx, dt, p, out, (r) => {
    set(ctx, fx.rocketFlame, "y", r.y + r.dir.y * 18 * SCALE);              // (x / z: moved by the game, with the rocket)
    r.trail += dt;
    if (r.trail >= TRAIL_MS) { r.trail = 0; emitPuff(ctx, r.x + r.dir.x * 10 * SCALE, r.y + r.dir.y * 10 * SCALE - 2, r.z + r.dir.z * 10 * SCALE, 26 * SCALE, 1100, 6, 1.6); }
  }, HIT);
}

// -- the man ---------------------------------------------------------------------------------------------------------------------
function spawnMan(ctx, p) {
  const { state } = ctx;
  const fr = frameAt(state.path, p, locate(state.path, p), rand(ATTACK_MIN, ATTACK_MAX));
  if (!fr) return false;
  const lat = VERGE_LAT[Math.random() < 0.5 ? 0 : 1] + rand(-120, 120);
  const w = worldAt(fr, lat);
  state.man = { x: w.x, z: w.z, fr };
  state.yaw = Math.atan2(-(p.x - w.x), -(p.z - w.z));
  state.gm.reload(w.x, heightAt(ctx, w.x, w.z) + 135 * SCALE, w.z);
  state.pose = POSE.CARRY;
  state.phase = "approach";
  state.phaseMs = 0;
  state.last = { x: p.x, z: p.z };
  state.placed = null;
  state.fireDist = rand(FIRE_DIST_MIN, FIRE_DIST_MAX);
  state.holdMs = rand(AIM_HOLD_MIN, AIM_HOLD_MAX) * 1000;
  ctx.engine.dispatchEvent(new CustomEvent("assault", { detail: { phase: "spawn" } }));
  return true;
}

/** Puts the man on the map in `pose`, but only writes to the game when something changed. */
function placeMan(ctx, pose, aimPitch = 0) {
  const { state } = ctx;
  const m = state.man, q = state.placed;
  const ap = Math.round(aimPitch * 400) / 400;
  if (q && q.pose === pose && q.yaw === state.yaw && q.ap === ap && q.loaded === state.gm.rocketLoaded) return;
  state.gm.place(pose, m.x, m.z, state.yaw, ap);
  state.placed = { pose, yaw: state.yaw, ap, loaded: state.gm.rocketLoaded };
}

function endAttack(ctx) {
  const { state } = ctx;
  state.gm.hide();
  state.man = null;
  state.phase = "idle";
  state.nextAt = ctx.elapsedMs + rand(RELOAD_MIN, RELOAD_MAX);
}

function stepAttack(ctx, dt, p, out) {
  const { state } = ctx;
  const m = state.man;
  const dt_s = dt / 1000;
  state.phaseMs += dt;
  const dist = Math.hypot(p.x - m.x, p.z - m.z);
  const speed = Math.hypot(p.vx, p.vz) * 12;

  // where he is aiming: the lead point (if the rocket is not on its way yet)
  const aiming = state.phase === "raise" || state.phase === "aim";
  let aimPitch = 0;
  if (aiming || state.phase === "approach") {
    const piv = state.gm.pivot;
    const lead = leadPoint(ctx, piv, p);
    const target = aiming ? Math.atan2(-(lead.x - m.x), -(lead.z - m.z)) : Math.atan2(-(p.x - m.x), -(p.z - m.z));
    state.yaw = turnTo(state.yaw, target, (aiming ? TURN_AIM : TURN_WATCH) * dt_s);
    aimPitch = clamp(Math.atan2(lead.y - piv.y, Math.hypot(lead.x - piv.x, lead.z - piv.z)), -MAX_PITCH, MAX_PITCH);
    state.aimRange = Math.hypot(lead.x - m.x, lead.z - m.z);
    state.lead = lead;
  }

  switch (state.phase) {
    case "approach":
      placeMan(ctx, POSE.CARRY);
      // he starts to bring the launcher down early enough to fire when you are `fireDist` away
      if (!out && (dist < state.fireDist + speed * (RAISE_S * 1000 + state.holdMs) / 1000 || (state.phaseMs > IMPATIENT_MS && dist < IMPATIENT_DIST))) { state.phase = "raise"; state.phaseMs = 0; }
      break;
    case "raise": {
      const k = clamp(state.phaseMs / (RAISE_S * 1000), 0, 1);
      placeMan(ctx, Math.min(POSE.AIMED, Math.floor(k * (POSE.AIMED + 1))), aimPitch);
      if (k >= 1) { state.phase = "aim"; state.phaseMs = 0; ctx.engine.dispatchEvent(new CustomEvent("assault", { detail: { phase: "aim" } })); }
      break;
    }
    case "aim":
      placeMan(ctx, POSE.AIMED, aimPitch);
      if (state.phaseMs >= state.holdMs) {
        fire(ctx, p);                           // from the levelled launcher just placed
        state.phase = "fired"; state.phaseMs = 0;
        placeMan(ctx, POSE.FIRED, aimPitch);
      }
      break;
    case "fired":
      placeMan(ctx, POSE.FIRED, aimPitch);
      if (state.phaseMs >= FIRE_HOLD_S * 1000) { state.phase = "lower"; state.phaseMs = 0; }
      break;
    case "lower": {
      const k = clamp(state.phaseMs / (LOWER_S * 1000), 0, 1);
      placeMan(ctx, Math.max(POSE.CARRY, POSE.AIMED - Math.floor(k * (POSE.AIMED + 1))));
      if (k >= 1) { state.phase = "after"; state.phaseMs = 0; }
      break;
    }
    case "after": {
      placeMan(ctx, POSE.CARRY);
      state.yaw = turnTo(state.yaw, Math.atan2(-(p.x - m.x), -(p.z - m.z)), TURN_WATCH * dt_s);
      const along = (p.x - m.x) * m.fr.sx + (p.z - m.z) * m.fr.sz;
      if (!state.rocket && !state.explo && (along > DONE_BEHIND || dist > DONE_FAR || state.phaseMs > DONE_MAX_MS)) endAttack(ctx);
      break;
    }
  }
}

export default {
  id: ID,
  name: "Griefer trollface",
  duration: 45,
  stack: "multi",            // triggered again while it runs: a second man, with his own timer (twice the attacks)

  start(ctx) {
    const { state, game } = ctx;
    state.path = readPath(ctx);
    state.phase = "loading";            // loading -> idle -> approach -> raise -> aim -> fired -> lower -> after -> idle ...
    state.phaseMs = 0;
    state.nextAt = 0;
    state.gm = null; state.fx = null; state.man = null; state.rocket = null; state.explo = null;
    state.wreck = null; state.crash = null;
    state.blastMs = 0;
    state.vhist = [];
    state.yaw = 0; state.aimRange = 0; state.placed = null; state.gy = 0;
    ensureAssets();
    sounds.load("rpg_fire");
    sounds.load("rpg_explosion");
    if (state.path.length < 4 || !game.isRacing()) {
      ctx.log?.("no road for an assault");
      state.phase = "none";
    }
  },

  tick(ctx, dtMs) {
    const { bridge, game, state } = ctx;
    if (state.phase === "none") { ctx.engine.stopEffect(ctx); return; }
    if (!game.isRacing()) return;
    const p = playerPose(ctx);
    const out = bridge.get(game.player("isCarOut")) === true;

    if (state.phase === "loading") {
      if (loading.error) { ctx.log?.("assault assets: " + loading.error.message); ctx.engine.stopEffect(ctx); return; }
      if (!loading.head || !loading.rpg) return;
      const gy = bridge.call(game.client("m_Terrain.GetHeightInfo"), [p.x, p.z]);
      state.gy = typeof gy === "number" ? gy : 0;
      state.gm = new Gunman(ctx, loading.head, loading.rpg, (x, z) => heightAt(ctx, x, z));
      if (!state.gm.ok || !spawnFx(ctx, ["rocketFlame", "blast"])) {
        ctx.log?.("assault meshes failed: " + game.getPhysics("lastError"));
        ctx.engine.stopEffect(ctx);
        return;
      }
      state.phase = "idle";
      state.nextAt = ctx.elapsedMs + FIRST_DELAY;
    }

    state.vhist.push({ t: ctx.elapsedMs, vx: p.vx * 12, vz: p.vz * 12 });
    while (state.vhist.length > 1 && ctx.elapsedMs - state.vhist[0].t > ACCEL_WINDOW_MS * 1.5) state.vhist.shift();
    updatePuffs(ctx, dtMs);
    stepExplosion(ctx, dtMs);
    if (state.blastMs > 0) {
      state.blastMs -= dtMs;
      if (state.blastMs <= 0) set(ctx, state.fx.blast, "visible", false);
    }
    if (state.rocket) stepRocket(ctx, dtMs, p, out);
    wreckStep(ctx, dtMs, p, out);
    state.crash?.tick(dtMs);                                      // the wheels that flew off

    // an attack that has begun is played to its end
    if (["raise", "aim", "fired", "lower"].includes(state.phase) || state.rocket || state.explo || state.wreck) ctx.durationMs += dtMs;
    if (state.phase === "idle") {
      if (ctx.elapsedMs >= state.nextAt && ctx.remainingMs > NO_NEW_ATTACK_MS && !out) spawnMan(ctx, p);
    } else {
      stepAttack(ctx, dtMs, p, out);
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    endWreck(ctx);
    state.crash?.finish();
    haltRocket(ctx);
    for (const n of state.gm?.propNumbers || []) game.dropProp(n);
    dropFx(ctx);
    state.gm = null; state.rocket = null; state.man = null;
  },
};
