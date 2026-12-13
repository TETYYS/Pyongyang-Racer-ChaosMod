// Trollface, Mine - the Griefer trollface man (spike-strip-model.js) has traded his RPG for a TM-46 anti-tank mine, and lobs it onto the road
// in front of you.
//
// * An attack: the man appears ATTACK_MIN..ATTACK_MAX units ahead (along the track's waypoint path, so it works round bends) on a random
//   verge, holding the mine, and turns to watch you come.
// * He throws at a RANDOM moment (picked per attack: when you are anywhere from THROW_BEFORE units before him to THROW_AFTER units past him),
//   so it can't be predicted - and a late throw is made from behind you: the mine flies over the car and lands ahead of it.
// * The target is always on your path, ahead of you: where you will be REACT_MIN..REACT_MAX seconds after the mine lands (the car's speed
//   and the length of the flight taken into account), so you see the throw and have a moment to react, whatever the moment he picks. It is
//   aimed at your sideways position on the road (and where it is drifting to), with a bit of random JITTER_LAT / JITTER_ALONG, so it is on your
//   line more often than not - but you can steer round it. The flight takes as long as the range needs (FLIGHT_MIN_S..FLIGHT_MAX_S) and ends
//   with the mine lying flat, armed. A late throw, from behind a fast car, is only in reach (MAX_RANGE) with a shorter margin, down to
//   MIN_REACT_START; if even that is out of reach he waits for a better moment, and gives up when you are well past. He throws anyway after IMPATIENT_MS if you have stopped within IMPATIENT_DIST.
// * A BAIT: if one of the map's oil barrels (fuel pickups) lies near where the man appeared, the mine is not aimed at your line but is
//   thrown just BARREL_GAP short of that barrel, in line with it, so you have to steer round the mine (a narrow gap: the barrel is picked up
//   within ~165 of its middle, the mine goes off when the car's body is within TRIGGER_R of it) or slow down a lot to still get the fuel.
//   If the mine goes off, the barrel is blown up with it (BLAST_DESTROYS_BARREL): a car that blows up at speed would roll on and collect it.
//   He throws at the moment that lets the mine land REACT_MIN..REACT_MAX seconds before you would reach it. A barrel that is gone by then
//   (collected, or removed by More Fuel) makes it an ordinary throw at your line.
// * Driving onto it (the car's path since the last frame is swept against the mine, so a fast car can't jump it) sets it off: sound, fireball,
//   dust, the wheels fly off, the body is gone and the car is halted for a moment, then put back on the track (rocket-fx.js blowUpCar - the
//   same as a rocket hit). That is one violation, "Your license should be void!" (violations.js). Nothing is done while isCarOut, and a jump
//   of the car (a reset) is not a crossing.
// * A mine you drive past is left lying until you are well past; then the man is gone and, RELOAD_MIN..RELOAD_MAX later, another appears
//   ahead (the same meshes are reused). No new attack starts in the last NO_NEW_ATTACK_MS; an attack that has begun is played to its end.
// * The engine fires `troll_mine` events ({ phase: "spawn" | "throw" | "landed" | "boom" | "dodged" }; spawn and throw say `bait: true`
//   when a barrel is the target).
//
// Meshes (all game props): the man's poses and head (spike-strip-model.js, with the mine in his hands: troll-mine-model.js), the thrown
// mine, and rocket-fx.js's fireball and smoke puffs. No rebuilt SWF is needed.

import { readPath, playerPose, locate, frameAt, worldAt, alongOf, latOf } from "../track.js";
import { sounds } from "../sound.js";
import { playerLat, turnTo } from "./spike-strip.js";
import { mineMan, POSE, THROW_RELEASE, loadGunmanHead, loadMine } from "./troll-mine-model.js";
import { rad2deg, rand, clamp, setProp as set, heightAt, spawnFx, dropFx, emitPuff, updatePuffs, fireball, stepExplosion, blowUpCar, carWrecked, wreckStep, endWreck } from "./rocket-fx.js";

const ID = "troll_mine";

const ATTACK_MIN = 11000, ATTACK_MAX = 14000;  // the man appears this far ahead (along the path); he is SCALE times life size, so he is seen from far
// Sideways from the path (+ = the player's left) of the verge he stands on, and the part of the road the mine can be thrown onto.
// Pyongyang: road -1350 .. 1250; Nürburgring (one way, ~2300 wide): edges about +-1150.
const ROADS = {
  pyongyang: { man: [-1640, 1540], road: [-1150, 1050] },
  ring: { man: [-1380, 1380], road: [-1000, 1000] },
};
const THROW_BEFORE = 9000, THROW_AFTER = 3500; // he throws when you are a random distance in this range along the road from him (- = still coming, + = past him)
const REACT_MIN = 0.9, REACT_MAX = 1.5;        // seconds between the mine landing and you reaching it (at your speed; picked per attack)
const MIN_AHEAD = 1800;                        // a car that is nearly stopped: the mine lands at least this far ahead
const MAX_RANGE = 10000, MIN_REACT_START = 0.4;   // he only starts a throw whose target is within this reach and still leaves this much time to react
// The mine has to fly faster than the car (top speed 3600) or it could never land ahead of it from behind: the further the target, the further
// ahead of you it must be, as you drive on while it flies.
const FLIGHT_SPEED = 6500;                     // units/s horizontally ...
const FLIGHT_MIN_S = 0.9, FLIGHT_MAX_S = 3.0;  // ... but no shorter / longer than this
const JITTER_LAT = 90, JITTER_ALONG = 160;     // targeting: sd of the sideways miss (a mine is 190 wide, a car 124) and the along-the-road scatter
const LEAD_DRIFT = 0.5;                        // how much of the car's sideways drift over the flight it is aimed ahead of
const THROW_S = 0.65;                          // the throw (the mine leaves his hands at THROW_RELEASE of it)
const HAND_H = 360, HAND_OUT = 140;            // where the mine leaves him: this high over the ground, this far towards the target
const MINE_LIFT = 3, MINE_SPIN = 9;            // lying this high above the road; spin in the air (rad/s)
const TURN_WATCH = 2.2, TURN_THROW = 9;        // rad/s: how fast he turns to watch you / to face the target for the throw
const IMPATIENT_MS = 7000, IMPATIENT_DIST = 7000;
const ARMED_MAX_MS = 10000;                    // a mine nobody has driven onto lies this long at the most
const PAST = 500;                              // you are this far past the mine: it was dodged
const GIVE_UP_BEHIND = 4500;                   // he never got a throw in: you are this far past him, so he leaves
const DONE_BEHIND = 2800, DONE_FAR = 20000, DONE_MAX_MS = 16000;
const CAR_HALF_LEN = 105, CAR_HALF_WID = 62;   // where the player's tyres are (from its middle)
const TRIGGER_R = 72;                          // the mine goes off when the car's body is this close to its middle (its radius is 95)
const TELEPORT = 900;                          // the car moved more than this since the last frame: a reset, not a drive onto the mine
const RELOAD_MIN = 2500, RELOAD_MAX = 5500;
const FIRST_DELAY = 400;
const NO_NEW_ATTACK_MS = 9000;
const PUFFS = 14;
const MESSAGE = "Your license should be void!";

// The bait: a mine in front of an oil barrel.
const OIL_TYPE = 1023;                         // Const.RObjectType.TREE3 (m_ObjType of the fuel barrels, which are RTreasure objects; `hit` goes false when collected)
const BARREL_NEAR_AHEAD = 6000, BARREL_NEAR_BEHIND = 3500;   // a barrel counts as "near the man" this far along the road beyond / short of him
const BARREL_ROAD_MARGIN = 250;                // ... and it must be on the road (within the verge limits of ROADS, plus this)
const BARREL_GAP = 700;                        // the mine lands this far short of the barrel (along the road, in line with it). Shorter and a car that blows up
                                               // at the mine at full speed still rolls on far enough (the game's tick is 12 Hz: 300 units at top speed) to pick the barrel up
const BARREL_JITTER_LAT = 20, BARREL_JITTER_ALONG = 40;   // a little scatter (sd), so it is not mathematically placed
const SPEED_FLOOR = 1200;                      // a slow car: the man throws when it is within this speed's reach of the mine
// A car that blows up at the mine at speed still rolls on for ~550 units (it takes ~0.8 s to stop) and would pick the barrel up, so the dilemma
// would be no dilemma at all: the blast takes the barrel with it (unless it is already collected).
const BLAST_DESTROYS_BARREL = true;

let loading = null;                            // { head, mine, error } - shared by every activation
function ensureAssets() {
  if (loading) return loading;
  loading = { head: null, mine: null, error: null };
  loadGunmanHead().then((h) => { loading.head = h; }, (e) => { loading.error = e; console.warn("[chaos] troll man head:", e); });
  loadMine().then((m) => { loading.mine = m; }, (e) => { loading.error = e; console.warn("[chaos] mine:", e); });
  return loading;
}

const emit = (ctx, phase, extra = {}) => ctx.engine.dispatchEvent(new CustomEvent(ID, { detail: { phase, ...extra } }));
const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) / 0.5;   // ~ N(0, 1), within +-3

// -- the bait: a mine in front of an oil barrel ------------------------------------------------------------------------------------
/** The map's fuel barrels that are still there: [{ x, z }]. (Read through the bridge: the game's own object list, nothing patched.) */
function liveBarrels(ctx) {
  const { bridge, game } = ctx;
  const L = game.client("m_Object");
  const n = bridge.num(`${L}.length`, 0);
  const out = [];
  for (let i = 0; i < n; i++) {
    if (bridge.num(`${L}.${i}.m_ObjType`, 0) !== OIL_TYPE || bridge.get(`${L}.${i}.hit`) !== true) continue;
    out.push({ i, x: bridge.num(`${L}.${i}.currState.loc.x`, 0), z: bridge.num(`${L}.${i}.currState.loc.z`, 0) });
  }
  return out;
}

const barrelThere = (ctx, b) => ctx.bridge.get(ctx.game.client(`m_Object.${b.i}.hit`)) === true;

/**
 * The oil barrel nearest to the man (his road frame `fr`, `ahead` units along the path from you) and where the mine goes: BARREL_GAP short
 * of it along the road, at the barrel's sideways position. { i, x, z (the barrel), mx, mz (the mine), fr (the road at the mine) } or null.
 */
function pickBarrel(ctx, p, fr, ahead, road) {
  const { state } = ctx;
  let best = null;
  for (const b of liveBarrels(ctx)) {
    const al = alongOf(fr, b.x, b.z), lat = latOf(fr, b.x, b.z);
    if (al < -BARREL_NEAR_BEHIND || al > BARREL_NEAR_AHEAD || lat < road[0] - BARREL_ROAD_MARGIN || lat > road[1] + BARREL_ROAD_MARGIN) continue;
    if (!best || Math.abs(al) < best.d) best = { ...b, d: Math.abs(al), al };
  }
  if (!best) return null;
  // the road's frame at the barrel (its distance along the path is refined: the road may bend between the man and it) ...
  const loc = locate(state.path, p);
  let dB = ahead + best.al, fb = null;
  for (let k = 0; k < 3; k++) {
    fb = frameAt(state.path, p, loc, dB);
    if (!fb) return null;
    dB += alongOf(fb, best.x, best.z);
  }
  fb = frameAt(state.path, p, loc, dB);
  // ... and at the mine, short of it
  const fm = fb && frameAt(state.path, p, loc, dB - BARREL_GAP);
  if (!fm) return null;
  const w = worldAt(fm, latOf(fb, best.x, best.z) + gauss() * BARREL_JITTER_LAT);
  const jitAlong = gauss() * BARREL_JITTER_ALONG;
  return { i: best.i, x: best.x, z: best.z, mx: w.x + fm.sx * jitAlong, mz: w.z + fm.sz * jitAlong, fr: fm };
}

/** The mine went off: the bait barrel goes with it (hidden and no longer a pickup, as More Fuel's clearBarrels does it), in a cloud of smoke. */
function blastBarrel(ctx) {
  const { bridge, game, state } = ctx;
  const b = state.attack?.barrel;
  if (!BLAST_DESTROYS_BARREL || !b || !barrelThere(ctx, b)) return;
  const L = game.client(`m_Object.${b.i}`);
  bridge.set(`${L}.hit`, false);
  bridge.set(`${L}.m_renderObject.visible`, false);
  const gy = heightAt(ctx, b.x, b.z);
  for (let i = 0; i < 8; i++) emitPuff(ctx, b.x + rand(-60, 60), gy + rand(10, 120), b.z + rand(-60, 60), rand(100, 180), rand(1200, 2000), rand(120, 260), 1.2);
  ctx.log?.(`troll mine: barrel ${b.i} blown up with it`);
}

/** The throw that puts the mine in front of the barrel `b` (same shape as aimTarget's; `react` = what you have after it lands at your speed). */
function barrelAim(ctx, p, b) {
  const a = ctx.state.attack;
  const range = Math.hypot(b.mx - a.x, b.mz - a.z);
  const flight = clamp(range / FLIGHT_SPEED, FLIGHT_MIN_S, FLIGHT_MAX_S);
  const speed = Math.hypot(p.vx, p.vz) * 12;
  const remaining = alongOf(a.fr, b.mx, b.mz) - alongOf(a.fr, p.x, p.z);        // what is left of the road to the mine
  const react = speed > 50 ? Math.max(0, remaining / speed - flight) : a.react;
  return { x: b.mx, z: b.mz, y: heightAt(ctx, b.mx, b.mz) + MINE_LIFT, fr: b.fr, range, flight, react, remaining, speed };
}

// -- the man -----------------------------------------------------------------------------------------------------------------------
function spawnMan(ctx, p) {
  const { state } = ctx;
  const ahead = rand(ATTACK_MIN, ATTACK_MAX);
  const fr = frameAt(state.path, p, locate(state.path, p), ahead);
  if (!fr) return false;
  const road = state.oneWay ? ROADS.ring : ROADS.pyongyang;
  const side = Math.random() < 0.5 ? 0 : 1;              // 0 = right verge, 1 = left
  const w = worldAt(fr, road.man[side] + rand(-60, 60));
  state.attack = {
    fr, road: road.road, x: w.x, z: w.z,
    throwAlong: rand(-THROW_BEFORE, THROW_AFTER),        // he throws when you are this far along the road from him
    react: rand(REACT_MIN, REACT_MAX),
    barrel: pickBarrel(ctx, p, fr, ahead, road.road),    // a fuel barrel near him: the mine goes in front of it (null: it goes on your line)
    thrown: false,
  };
  state.yaw = Math.atan2(-(p.x - w.x), -(p.z - w.z));
  state.phase = "approach";
  state.phaseMs = 0;
  state.placed = null;
  const bait = !!state.attack.barrel;
  if (bait) ctx.log?.(`troll mine: bait for barrel ${state.attack.barrel.i}`);
  emit(ctx, "spawn", { side: side === 0 ? "right" : "left", bait });
  return true;
}

function placeMan(ctx, pose) {
  const { state } = ctx;
  const a = state.attack, q = state.placed;
  if (q && q.pose === pose && q.yaw === state.yaw) return;
  state.man.place(pose, a.x, a.z, state.yaw);
  state.placed = { pose, yaw: state.yaw };
}

function endAttack(ctx) {
  const { state } = ctx;
  state.man.hide();
  if (state.mine) { set(ctx, state.mineProp, "visible", false); state.mine = null; }
  state.attack = null;
  state.phase = "idle";
  state.nextAt = ctx.elapsedMs + rand(RELOAD_MIN, RELOAD_MAX);
}

// -- the mine ----------------------------------------------------------------------------------------------------------------------
/**
 * Where the mine would go if it left his hands now: on your path, ahead of you by what you drive while it flies and for `react` seconds
 * after it lands (the flight time depends on the range, so this is iterated), with the jitter `jit` ({ lat, along }, so the target doesn't
 * jump about from frame to frame). { x, y, z, fr (the road's frame at the target), range, flight, react (seconds you have after it lands) }.
 * Null if there is no road there.
 */
function aimTarget(ctx, p, jit) {
  const { state } = ctx;
  const a = state.attack;
  const speed = Math.hypot(p.vx, p.vz) * 12;
  const loc = locate(state.path, p);
  const latNow = playerLat(state.path, p);
  const here = frameAt(state.path, p, loc, 60);          // the road's direction where you are
  const latV = here ? (-p.vx * here.sz + p.vz * here.sx) * 12 : 0;   // your sideways drift across the road (units/s, + = left)
  let flight = 1.5, ahead = MIN_AHEAD, fr = null, w = null;
  for (let i = 0; i < 6; i++) {
    ahead = Math.max(MIN_AHEAD, speed * (flight + a.react));
    fr = frameAt(state.path, p, loc, ahead);
    if (!fr) return null;
    const lat = clamp(latNow + latV * (flight + a.react) * LEAD_DRIFT + jit.lat, a.road[0], a.road[1]);
    w = worldAt(fr, lat);
    flight = clamp(Math.hypot(w.x - a.x, w.z - a.z) / FLIGHT_SPEED, FLIGHT_MIN_S, FLIGHT_MAX_S);
  }
  const x = w.x + fr.sx * jit.along, z = w.z + fr.sz * jit.along;
  const range = Math.hypot(x - a.x, z - a.z);
  // the time you have after it lands: what you drive to the target, less the flight
  const react = speed > 50 ? Math.max(0, ahead / speed - flight) : a.react;
  return { x, z, y: heightAt(ctx, x, z) + MINE_LIFT, fr, range, flight, react };
}

/** The mine leaves his hands for `t` (from aimTarget). */
function throwMine(ctx, t) {
  const { game, state } = ctx;
  const a = state.attack;
  const aim = Math.atan2(-(t.x - a.x), -(t.z - a.z));
  const sx = a.x - Math.sin(aim) * HAND_OUT, sz = a.z - Math.cos(aim) * HAND_OUT, sy = heightAt(ctx, a.x, a.z) + HAND_H;
  const range = Math.hypot(t.x - sx, t.z - sz);
  state.mine = { phase: "fly", t: 0, sx, sy, sz, x: t.x, y: t.y, z: t.z, fr: t.fr, flight: t.flight, apex: clamp(range * 0.15, 300, 1100), spin: rand(0, 360) };
  const m = state.mine;
  set(ctx, state.mineProp, "x", sx); set(ctx, state.mineProp, "y", sy); set(ctx, state.mineProp, "z", sz);
  set(ctx, state.mineProp, "rotationY", m.spin);
  set(ctx, state.mineProp, "visible", true);
  game.setMeshVelocity(1, state.mineProp, (t.x - sx) / m.flight, (t.z - sz) / m.flight);
  a.thrown = true;
  state.man.place(POSE.THROW + POSE.THROW_N - 1, a.x, a.z, state.yaw);
  emit(ctx, "throw", { range: Math.round(range), flight: +m.flight.toFixed(2), react: +t.react.toFixed(2), along: Math.round(a.playerAlong ?? 0), bait: !!a.barrel });
}

function stepMine(ctx, dt, p) {
  const { game, state } = ctx;
  const m = state.mine;
  if (!m) return;
  if (m.phase === "fly") {
    m.t += dt / 1000;
    const k = clamp(m.t / m.flight, 0, 1);
    if (k < 1) {
      set(ctx, state.mineProp, "y", m.sy + (m.y - m.sy) * k + 4 * m.apex * k * (1 - k));
      set(ctx, state.mineProp, "rotationY", m.spin + m.t * MINE_SPIN * rad2deg);
      return;
    }
    // landed: exactly where it was aimed, lying flat and armed
    game.setMeshVelocity(1, state.mineProp, 0, 0);
    set(ctx, state.mineProp, "x", m.x); set(ctx, state.mineProp, "y", m.y); set(ctx, state.mineProp, "z", m.z);
    set(ctx, state.mineProp, "rotationY", m.spin + m.flight * MINE_SPIN * rad2deg);
    m.phase = "armed"; m.armedMs = 0;
    for (let i = 0; i < 3; i++) emitPuff(ctx, m.x + rand(-50, 50), m.y + rand(5, 25), m.z + rand(-50, 50), rand(50, 80), rand(500, 800), rand(20, 50), 1.2);   // a little dust
    emit(ctx, "landed");
    return;
  }
  m.armedMs += dt;
  if (!m.dodged && alongOf(m.fr, p.x, p.z) - alongOf(m.fr, m.x, m.z) > PAST) { m.dodged = true; emit(ctx, "dodged"); }
  if (m.armedMs > ARMED_MAX_MS) { set(ctx, state.mineProp, "visible", false); state.mine = null; }
}

/** Did the car's body get to the mine between the last frame and now? Sampled along its path. */
function drovOnto(ctx, last, p) {
  const m = ctx.state.mine;
  const hl = Math.hypot(p.hx, p.hz) || 1, ax = p.hx / hl, az = p.hz / hl;
  const len = Math.hypot(p.x - last.x, p.z - last.z);
  const steps = Math.max(1, Math.ceil(len / 25));
  for (let i = 0; i <= steps; i++) {
    const k = i / steps;
    const dx = m.x - (last.x + (p.x - last.x) * k), dz = m.z - (last.z + (p.z - last.z) * k);
    const al = dx * ax + dz * az, lt = -dx * az + dz * ax;
    if (Math.hypot(al - clamp(al, -CAR_HALF_LEN, CAR_HALF_LEN), lt - clamp(lt, -CAR_HALF_WID, CAR_HALF_WID)) < TRIGGER_R) return true;
  }
  return false;
}

function detonate(ctx, p) {
  const { state } = ctx;
  const m = state.mine;
  state.mine = null;
  set(ctx, state.mineProp, "visible", false);
  const gy = heightAt(ctx, m.x, m.z);
  fireball(ctx, m.x, gy + 40, m.z, 1.9);
  for (let i = 0; i < 10; i++) emitPuff(ctx, m.x + rand(-80, 80), gy + rand(10, 90), m.z + rand(-80, 80), rand(120, 210), rand(1400, 2300), rand(120, 280), 1.2);
  sounds.play("rpg_explosion", { gain: 1.15 });
  ctx.engine.violations.report("mine", MESSAGE);
  blastBarrel(ctx);
  blowUpCar(ctx, p);
  ctx.log?.("troll mine: boom");
  emit(ctx, "boom", { speed: Math.round(Math.hypot(p.vx, p.vz) * 12) });
}

// -- the attack --------------------------------------------------------------------------------------------------------------------
function stepAttack(ctx, dt, p, out) {
  const { state } = ctx;
  const a = state.attack;
  const dt_s = dt / 1000;
  state.phaseMs += dt;
  const along = alongOf(a.fr, p.x, p.z);                 // from the man's line along the road: < 0 you are still coming, > 0 you are past him
  const dist = Math.hypot(p.x - a.x, p.z - a.z);
  const watch = Math.atan2(-(p.x - a.x), -(p.z - a.z));

  switch (state.phase) {
    case "approach": {
      state.yaw = turnTo(state.yaw, watch, TURN_WATCH * dt_s);
      placeMan(ctx, POSE.HOLD);
      const impatient = state.phaseMs > IMPATIENT_MS && dist < IMPATIENT_DIST;
      if (a.barrel && !barrelThere(ctx, a.barrel)) a.barrel = null;     // the barrel is gone (More Fuel took it back): an ordinary throw
      if (a.barrel) {
        // the bait: he throws when the mine would land `react` seconds before you get to it (at your speed, at least SPEED_FLOOR)
        const q = barrelAim(ctx, p, a.barrel);
        if (q.remaining < -PAST) { a.skipped = true; state.phase = "after"; state.phaseMs = 0; break; }      // you are past the mine's spot
        const need = THROW_S * THROW_RELEASE + q.flight + a.react;
        if (!out && (q.remaining / Math.max(q.speed, SPEED_FLOOR) <= need || impatient)) { state.phase = "throw"; state.phaseMs = 0; state.lastAim = q; }
        break;
      }
      const due = along >= a.throwAlong || impatient;
      if (!out && due) {
        a.jit ||= { lat: gauss() * JITTER_LAT, along: gauss() * JITTER_ALONG };     // (picked once, so the target doesn't jump between frames)
        // (a late throw, from behind a fast car, is only in reach with a shorter margin: take the longest margin that is)
        const want = a.react;
        let t = null;
        for (let r = want; r >= MIN_REACT_START - 1e-6 && !t; r -= 0.1) {
          a.react = r;
          const q = aimTarget(ctx, p, a.jit);
          if (q && q.range < MAX_RANGE && q.react >= MIN_REACT_START) t = q;
        }
        if (t) { state.phase = "throw"; state.phaseMs = 0; state.lastAim = t; }
        else {
          a.react = want;
          if (along > GIVE_UP_BEHIND) { state.phase = "after"; state.phaseMs = 0; }   // never got a throw in
        }
      }
      break;
    }
    case "throw": {
      const t = (a.barrel ? barrelAim(ctx, p, a.barrel) : aimTarget(ctx, p, a.jit)) || state.lastAim;
      state.lastAim = t;
      state.yaw = turnTo(state.yaw, Math.atan2(-(t.x - a.x), -(t.z - a.z)), TURN_THROW * dt_s);
      const k = clamp(state.phaseMs / (THROW_S * 1000), 0, 1);
      if (k < THROW_RELEASE || a.thrown) placeMan(ctx, POSE.THROW + Math.min(POSE.THROW_N - 1, Math.floor(k * POSE.THROW_N)));
      else { a.playerAlong = along; throwMine(ctx, t); }   // (places the released pose itself)
      if (k >= 1 && a.thrown) { state.phase = "after"; state.phaseMs = 0; }
      break;
    }
    case "after": {
      state.yaw = turnTo(state.yaw, watch, TURN_WATCH * dt_s);
      placeMan(ctx, POSE.AFTER);
      if (state.wreck || state.explo) break;                                     // the blast is still the show
      // he leaves when the mine is gone (blown up, or it lay too long), or you are well past it / far away / it took too long
      const pastMine = state.mine ? alongOf(state.mine.fr, p.x, p.z) - alongOf(state.mine.fr, state.mine.x, state.mine.z) > DONE_BEHIND : false;
      if ((a.thrown && !state.mine) || (!a.thrown && (a.skipped || along > GIVE_UP_BEHIND)) || pastMine || dist > DONE_FAR || state.phaseMs > DONE_MAX_MS) endAttack(ctx);
      break;
    }
  }
}

export default {
  id: ID,
  name: "Trollface, Mine",
  duration: 40,
  stack: "multi",            // triggered again while it runs: a second man, with his own timer (twice the mines)

  start(ctx) {
    const { state, game } = ctx;
    state.path = readPath(ctx);
    state.oneWay = ctx.bridge.num("common.RGameCommon::g_TrackID", 1) !== 1;
    state.phase = "loading";            // loading -> idle -> approach -> throw -> after -> idle ...
    state.phaseMs = 0;
    state.nextAt = 0;
    state.man = null; state.attack = null; state.mine = null; state.mineProp = -1;
    state.fx = null; state.wreck = null; state.crash = null; state.explo = null; state.lastAim = null;
    state.yaw = 0; state.placed = null; state.gy = 0; state.last = null;
    ensureAssets();
    sounds.load("rpg_explosion");
    if (state.path.length < 4 || !game.isRacing()) {
      ctx.log?.("no road for a mine");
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
      if (loading.error) { ctx.log?.("troll mine assets: " + loading.error.message); ctx.engine.stopEffect(ctx); return; }
      if (!loading.head || !loading.mine) return;
      heightAt(ctx, p.x, p.z);
      const mine = loading.mine;
      state.man = mineMan(ctx, loading.head, mine, (x, z) => heightAt(ctx, x, z));
      state.mineProp = game.spawnProp(mine.verts, mine.tris, mine.pal, 0);     // (lies on the road: the car always draws over it)
      if (state.mineProp >= 0) set(ctx, state.mineProp, "visible", false);
      if (!state.man.ok || state.mineProp < 0 || !spawnFx(ctx, [], undefined, PUFFS)) {
        ctx.log?.("troll mine meshes failed: " + game.getPhysics("lastError"));
        ctx.engine.stopEffect(ctx);
        return;
      }
      state.phase = "idle";
      state.nextAt = ctx.elapsedMs + FIRST_DELAY;
    }

    updatePuffs(ctx, dtMs);
    stepExplosion(ctx, dtMs);
    state.crash?.tick(dtMs);                                      // the wheels that flew off
    stepMine(ctx, dtMs, p);

    // driving onto an armed mine (not while the game is putting the car back, and a jump of the car is a reset, not a drive)
    const last = state.last;
    state.last = { x: p.x, z: p.z };
    if (state.mine?.phase === "armed" && !carWrecked(ctx) && !out && last && Math.hypot(p.x - last.x, p.z - last.z) < TELEPORT && drovOnto(ctx, last, p)) detonate(ctx, p);
    wreckStep(ctx, dtMs, p, out);

    // an attack that has begun (the throw, the mine in the air or armed, the blast and the wreck) is played to its end
    if (state.phase === "throw" || state.mine || state.explo || state.wreck) ctx.durationMs += dtMs;
    if (state.phase === "idle") {
      if (ctx.elapsedMs >= state.nextAt && ctx.remainingMs > NO_NEW_ATTACK_MS && !out && !carWrecked(ctx)) spawnMan(ctx, p);
    } else if (state.attack) {
      stepAttack(ctx, dtMs, p, out);
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    endWreck(ctx);
    state.crash?.finish();
    if (state.mine && state.mine.phase === "fly") game.setMeshVelocity(1, state.mineProp, 0, 0);
    for (const n of state.man?.propNumbers || []) game.dropProp(n);
    if (state.mineProp >= 0) game.dropProp(state.mineProp);
    dropFx(ctx);
    state.man = null; state.attack = null; state.mine = null; state.mineProp = -1;
  },
};
