// Spike Strip - the Griefer trollface man (assault-model.js) has swapped his RPG for a police spike strip.
//
// * An attack: the man appears ATTACK_MIN..ATTACK_MAX units ahead (along the track's waypoint path, so it works round bends) on the verge of
//   the half of the road you are driving in, holding the folded strip, and turns to watch you come.
// * When you are a random DEPLOY_MIN..DEPLOY_MAX away (picked per attack, counting the time the throw takes) he turns to the road and
//   throws: the strip spreads out across THREE LANES (STRIP_LEN units, from his verge to just past the middle of the road) in SPREAD_S,
//   like an accordion strip, and he holds its cord. On the Pyongyang road that is your half (dodge into the other half: the oncoming
//   lanes); on the Nürburgring it is the same width from his side, so the far side of the road stays open. He throws anyway after
//   IMPATIENT_MS if you have stopped within IMPATIENT_DIST.
//   The strip only covers as much road as it has spread over: driving past its tip while it is still spreading gets you through.
// * Driving over it (the car's path since the last frame is swept against the strip, so a fast car can't jump it): the tyres burst
//   (tire.wav, rubber smoke) and that is one violation, but without the policewoman's pop-up (violations.reportSilent). The car breaks down: it drags
//   to a halt (HALT_TAU_S, shimmying: kicks that alternate sides), is stopped dead after HALT_MS at the latest, and is held on that spot
//   whatever the throttle does until BROKEN_MS after the burst; then the tyres are fixed and you drive on. Nothing is done while
//   isCarOut, and a jump of the car (a reset) is not a crossing.
// * Once you are past (or after STRIP_MAX_MS) he pulls the strip back in, holds the folded pack again and is gone when you are well past;
//   RELOAD_MIN..RELOAD_MAX later another man appears ahead (the same meshes are reused). No new attack starts in the last NO_NEW_ATTACK_MS,
//   an attack that has begun and the flat tyres are always played to their end.
// * The engine fires `spike_strip` events ({ phase: "spawn" | "deploy" | "hit" | "stopped" | "dodged" | "retract" | "repaired" }).
//
// Meshes (all game props, written by the page; the man and the strip don't move by themselves): the man's poses and head (StripMan,
// spike-strip-model.js), SEGMENTS strip segments and a pool of smoke puffs. No rebuilt SWF is needed.

import { readPath, playerPose, locate, frameAt, worldAt, alongOf, latOf, nextIdx } from "../track.js";
import { sounds } from "../sound.js";
import { icosphere } from "./assault-model.js";
import { StripMan, SCALE, POSE, THROW_RELEASE, STRIP_PAL, stripSegment, loadGunmanHead } from "./spike-strip-model.js";

const PHYS = "chaosmod.CarPhysics";
const ID = "spike_strip";
const rad2deg = 180 / Math.PI;
const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const ATTACK_MIN = 11000, ATTACK_MAX = 14000;  // the man appears this far ahead (along the path); he is SCALE times life size, so he is seen from far
// Where the man stands and where the strip runs, sideways from the path (+ = the player's left), for the right-hand (-) and left-hand (+) verge.
// Pyongyang: the road is -1350 .. 1250 with three lanes per direction (lane centres -265 / -660 / -1060, see heavy-traffic.js), so three lanes
// = one half of the road. Nürburgring (one-way, ~2300 wide, edges about +-1150): the same strip from the edge.
const ROADS = {
  pyongyang: { man: [-1640, 1540], from: [-1420, 1320], len: [1470, 1370] },
  ring: { man: [-1380, 1380], from: [-1200, 1200], len: [1450, 1450] },
};
const MAN_BACK = 140;                          // he stands this far before the strip line (along the road), so he isn't on it
const SEGMENTS = 8;
const STRIP_DEPTH = 90, STRIP_H = 10, SPIKE_H = 26;   // the strip: along the road, the bar's height, the spikes on top
const LIFT = 2;
const DEPLOY_MIN = 2600, DEPLOY_MAX = 5200;    // the strip is spread when you are a random distance in this range away (picked per attack)
const THROW_S = 0.6, SPREAD_S = 0.45;          // the throw (the pack leaves his hands at THROW_RELEASE of it), then the strip spreads out
const IMPATIENT_MS = 7000, IMPATIENT_DIST = 7000;
const TURN_WATCH = 2.2, TURN_THROW = 9;        // rad/s: how fast he turns to watch you / to face the road for the throw
const STRIP_MAX_MS = 15000;                    // the strip is pulled in after this long even if you haven't come past
const RETRACT_AFTER = 700, RETRACT_S = 0.8;    // you are this far past the strip line: he pulls it in, in this long
const DONE_BEHIND = 2500, DONE_FAR = 16000, DONE_MAX_MS = 12000;
const CAR_HALF_LEN = 105, CAR_HALF_WID = 62;   // where the player's tyres are (from its middle): the strip has to touch them
const TELEPORT = 900;                          // the car moved more than this since the last frame: a reset, not a drive over the strip
const BROKEN_MS = 5000;                        // from the burst until the tyres are fixed and you can drive on
const HALT_TAU_S = 0.35, HALT_MS = 1100;       // the car drags to a halt (speed time constant), and is stopped dead after this long at the latest
const STOPPED_SPEED = 60;                      // units/s: slower than this it counts as stopped
const WOBBLE_MIN_MS = 220, WOBBLE_MAX_MS = 480;
const WOBBLE_LAT = 14, WOBBLE_SPIN = 1.8;      // the strongest wobble kick (kickPlayer units: sideways speed per tick, degrees of yaw per tick)
const PUFFS = 8;
const RELOAD_MIN = 3000, RELOAD_MAX = 6000;
const FIRST_DELAY = 400;
const NO_NEW_ATTACK_MS = 9000;

let loading = null;                            // { head, error } - shared by every activation
function ensureAssets() {
  if (loading) return loading;
  loading = { head: null, error: null };
  loadGunmanHead().then((h) => { loading.head = h; }, (e) => { loading.error = e; console.warn("[chaos] spike man head:", e); });
  return loading;
}

function heightAt(ctx, x, z) {
  const y = ctx.bridge.call(ctx.game.client("m_Terrain.GetHeightInfo"), [x, z]);
  if (typeof y === "number") ctx.state.gy = y;
  return ctx.state.gy ?? 0;
}

const set = (ctx, n, prop, v) => ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v);
export const turnTo = (cur, target, step) => {
  const d = ((target - cur + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  return cur + clamp(d, -step, step);
};
const ease = (k) => 1 - (1 - k) * (1 - k);
const emit = (ctx, phase, extra = {}) => ctx.engine.dispatchEvent(new CustomEvent("spike_strip", { detail: { phase, ...extra } }));

// -- meshes ----------------------------------------------------------------------------------------------------------------------
function spawnMeshes(ctx) {
  const { game, state } = ctx;
  const own = [];
  const make = (m, pal) => { const n = game.spawnProp(m.verts, m.tris, pal, 0); if (n >= 0) { own.push(n); set(ctx, n, "visible", false); } return n; };
  // the longest strip of any road, split in SEGMENTS (a shorter strip just overlaps its segments a little more)
  const segLen = Math.max(...Object.values(ROADS).flatMap((r) => r.len)) / SEGMENTS;
  state.segs = Array.from({ length: SEGMENTS }, (_, i) => make(stripSegment(segLen + 4, STRIP_DEPTH, STRIP_H, SPIKE_H, i % 2), STRIP_PAL));
  state.segLen = segLen;
  state.puffs = Array.from({ length: PUFFS }, () => ({ n: make(icosphere(0), [0x2a2826]), age: 1, life: 1, s0: 1, y: 0, rise: 0 }));
  state.own = own;
  return state.segs.every((n) => n >= 0) && state.puffs.every((p) => p.n >= 0);
}

function emitPuff(ctx, x, y, z, s0, lifeMs, rise) {
  const puffs = ctx.state.puffs;
  let p = puffs.find((q) => q.age >= q.life);
  if (!p) p = puffs.reduce((a, b) => (a.age / a.life > b.age / b.life ? a : b));
  Object.assign(p, { age: 0, life: lifeMs, s0, y, rise });
  set(ctx, p.n, "x", x); set(ctx, p.n, "y", y); set(ctx, p.n, "z", z);
  set(ctx, p.n, "scale", s0 * 0.5);
  set(ctx, p.n, "visible", true);
}

function updatePuffs(ctx, dt) {
  for (const p of ctx.state.puffs) {
    if (p.age >= p.life) continue;
    p.age += dt;
    if (p.age >= p.life) { set(ctx, p.n, "visible", false); continue; }
    const k = p.age / p.life;
    p.y += p.rise * dt / 1000;
    set(ctx, p.n, "scale", Math.max(0.5, p.s0 * (0.5 + 1.5 * k) * (1 - k * k * k)));
    set(ctx, p.n, "y", p.y);
  }
}

/** Lays the strip out to `e` (0 = bunched up at the man's verge, 1 = across three lanes). e <= 0 hides it. */
function placeStrip(ctx, e) {
  const { state } = ctx;
  const a = state.attack;
  if (a.shownE === e) return;
  a.shownE = e;
  const vis = e > 0;
  for (let i = 0; i < SEGMENTS; i++) {
    const n = state.segs[i];
    if (!vis) { set(ctx, n, "visible", false); continue; }
    const c = (i + 0.5) * a.segLen;                     // the segment's middle, from the strip's start, when fully spread
    const lat = a.from + a.sgn * (state.segLen / 2 + (c - state.segLen / 2) * e);   // bunched at the start -> spread out
    const w = worldAt(a.fr, lat);
    set(ctx, n, "x", w.x); set(ctx, n, "z", w.z); set(ctx, n, "y", heightAt(ctx, w.x, w.z) + LIFT);
    set(ctx, n, "rotationY", a.stripYaw * rad2deg);
    set(ctx, n, "visible", true);
  }
}

/** The stretch of road (sideways, from the path) the strip covers now: [lo, hi], or null. */
function coverage(ctx) {
  const { state } = ctx;
  const a = state.attack;
  if (!a || a.e <= 0.05) return null;
  const near = a.from, tip = a.from + a.sgn * (state.segLen + (a.len - state.segLen) * a.e);
  return [Math.min(near, tip), Math.max(near, tip)];
}

/** Did the car drive over the strip between the last frame and now? Sampled along its path; its tyres must touch the strip. */
function crossed(ctx, last, p) {
  const a = ctx.state.attack;
  const cov = coverage(ctx);
  if (!cov) return false;
  const hl = Math.hypot(p.hx, p.hz) || 1, hx = p.hx / hl, hz = p.hz / hl;
  const cs = Math.abs(hx * a.fr.sx + hz * a.fr.sz), sn = Math.abs(hx * a.fr.sz - hz * a.fr.sx);
  const halfA = CAR_HALF_LEN * cs + CAR_HALF_WID * sn + STRIP_DEPTH / 2;   // the car's tyres, along the road, plus the strip's own depth
  const halfL = CAR_HALF_LEN * sn + CAR_HALF_WID * cs;
  const len = Math.hypot(p.x - last.x, p.z - last.z);
  const steps = Math.max(1, Math.ceil(len / 25));
  for (let i = 0; i <= steps; i++) {
    const k = i / steps;
    const x = last.x + (p.x - last.x) * k, z = last.z + (p.z - last.z) * k;
    const al = alongOf(a.fr, x, z), lt = latOf(a.fr, x, z);
    if (Math.abs(al) < halfA && lt + halfL > cov[0] && lt - halfL < cov[1]) return true;
  }
  return false;
}

// -- the man and his strip -------------------------------------------------------------------------------------------------------
/** Sideways position of the player from the path near it (+ = left). */
export function playerLat(path, p) {
  const loc = locate(path, p);
  const prev = nextIdx(path, loc.t, -loc.dir);
  let sx = path[loc.t][0] - path[prev][0], sz = path[loc.t][1] - path[prev][1];
  const l = Math.hypot(sx, sz) || 1;
  return latOf({ x: path[prev][0], z: path[prev][1], sx: sx / l, sz: sz / l }, p.x, p.z);
}

function spawnMan(ctx, p) {
  const { state } = ctx;
  const fr = frameAt(state.path, p, locate(state.path, p), rand(ATTACK_MIN, ATTACK_MAX));
  if (!fr) return false;
  const road = state.oneWay ? ROADS.ring : ROADS.pyongyang;
  const side = playerLat(state.path, p) > 0 ? 1 : 0;     // the half of the road you are in: 0 = right, 1 = left
  const sgn = side === 0 ? 1 : -1;                        // from his verge towards the middle of the road (+ = left)
  const manLat = road.man[side] + rand(-60, 60);
  const back = { x: -fr.sx * MAN_BACK, z: -fr.sz * MAN_BACK };
  const w = worldAt(fr, manLat);
  const across = { x: -fr.sz * sgn, z: fr.sx * sgn };    // the direction he throws in
  state.attack = {
    fr, sgn, from: road.from[side], len: road.len[side], segLen: road.len[side] / SEGMENTS,
    x: w.x + back.x, z: w.z + back.z,
    roadYaw: Math.atan2(-across.x, -across.z),           // facing the road
    stripYaw: Math.atan2(-fr.sx, -fr.sz),                // the segments' long side (model x) across the road
    deployDist: rand(DEPLOY_MIN, DEPLOY_MAX),
    e: 0, shownE: null, hit: false, done: false, deployedMs: 0,
  };
  state.yaw = Math.atan2(-(p.x - state.attack.x), -(p.z - state.attack.z));
  state.phase = "approach";
  state.phaseMs = 0;
  state.placed = null;
  emit(ctx, "spawn", { side: side === 0 ? "right" : "left" });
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
  if (state.attack) placeStrip(ctx, 0);
  state.attack = null;
  state.phase = "idle";
  state.nextAt = ctx.elapsedMs + rand(RELOAD_MIN, RELOAD_MAX);
}

function stepAttack(ctx, dt, p, out) {
  const { state } = ctx;
  const a = state.attack;
  const dt_s = dt / 1000;
  state.phaseMs += dt;
  const along = alongOf(a.fr, p.x, p.z);                 // < 0: you haven't reached the strip line yet
  const dist = Math.hypot(p.x - a.x, p.z - a.z);
  const speed = Math.hypot(p.vx, p.vz) * 12;
  const watch = Math.atan2(-(p.x - a.x), -(p.z - a.z));

  switch (state.phase) {
    case "approach": {
      state.yaw = turnTo(state.yaw, watch, TURN_WATCH * dt_s);
      placeMan(ctx, POSE.HOLD);
      if (along > 0) { state.phase = "after"; state.phaseMs = 0; break; }   // you got past before he did anything
      // he starts the throw early enough for the strip to be out when you are `deployDist` away
      const lead = speed * (THROW_S * THROW_RELEASE + SPREAD_S * 0.5);
      if (!out && (-along < a.deployDist + lead || (state.phaseMs > IMPATIENT_MS && dist < IMPATIENT_DIST))) { state.phase = "throw"; state.phaseMs = 0; }
      break;
    }
    case "throw": {
      state.yaw = turnTo(state.yaw, a.roadYaw, TURN_THROW * dt_s);
      const k = clamp(state.phaseMs / (THROW_S * 1000), 0, 1);
      placeMan(ctx, POSE.THROW + Math.min(POSE.THROW_N - 1, Math.floor(k * POSE.THROW_N)));
      if (k >= THROW_RELEASE) {
        if (!a.thrown) { a.thrown = true; emit(ctx, "deploy"); }
        a.e = ease(clamp((state.phaseMs - THROW_S * THROW_RELEASE * 1000) / (SPREAD_S * 1000), 0, 1));
        placeStrip(ctx, a.e);
      }
      if (k >= 1 && a.e >= 1) { state.phase = "deployed"; state.phaseMs = 0; }
      break;
    }
    case "deployed":
      state.yaw = turnTo(state.yaw, a.roadYaw, TURN_THROW * dt_s);
      placeMan(ctx, POSE.CORD);
      // (a car that burst its tyres may have stopped on the strip: it is pulled in once the car is fixed)
      if (along > RETRACT_AFTER || (a.hit && !state.flat) || state.phaseMs > STRIP_MAX_MS) {
        if (!a.hit && along > 0) emit(ctx, "dodged");
        state.phase = "retract"; state.phaseMs = 0;
        emit(ctx, "retract");
      }
      break;
    case "retract": {
      state.yaw = turnTo(state.yaw, a.roadYaw, TURN_THROW * dt_s);
      placeMan(ctx, POSE.PULL);
      const k = clamp(state.phaseMs / (RETRACT_S * 1000), 0, 1);
      a.e = 1 - ease(k);
      placeStrip(ctx, k >= 1 ? 0 : a.e);
      if (k >= 1) { a.e = 0; state.phase = "after"; state.phaseMs = 0; }
      break;
    }
    case "after":
      state.yaw = turnTo(state.yaw, watch, TURN_WATCH * dt_s);
      placeMan(ctx, POSE.HOLD);                         // the folded strip is back in his hands
      if (along > DONE_BEHIND || dist > DONE_FAR || state.phaseMs > DONE_MAX_MS) endAttack(ctx);
      break;
  }
}

// -- flat tyres --------------------------------------------------------------------------------------------------------------------
function puncture(ctx, p) {
  const { state } = ctx;
  state.attack.hit = true;
  state.flat = { ms: 0, wobbleIn: rand(WOBBLE_MIN_MS, WOBBLE_MAX_MS), pin: null };
  sounds.play("tire", { gain: 1 });
  ctx.engine.violations.reportSilent("spikes");
  const gy = heightAt(ctx, p.x, p.z);
  for (let i = 0; i < 5; i++) emitPuff(ctx, p.x + rand(-90, 90), gy + rand(15, 50), p.z + rand(-90, 90), rand(60, 110), rand(900, 1500), rand(40, 90));
  ctx.log?.("spike strip: tyres burst");
  emit(ctx, "hit", { speed: Math.round(Math.hypot(p.vx, p.vz) * 12) });
}

/**
 * The car on burst tyres: it drags to a halt, shimmying, and then stays stopped dead (whatever the throttle does) until BROKEN_MS after
 * the burst. Held by writing the velocity to 0 every frame and putting the car back on the spot where it stopped: the game adds the
 * throttle's push each tick between our writes, so a velocity write alone would let it creep on.
 */
function flatStep(ctx, dt, p, out) {
  const { bridge, game, state } = ctx;
  const f = state.flat;
  f.ms += dt;
  if (f.ms >= BROKEN_MS) { state.flat = null; emit(ctx, "repaired"); return; }
  if (out) { f.pin = null; return; }           // the game is putting the car back: leave it alone, and stop it again where it lands
  const speed = Math.hypot(p.vx, p.vz) * 12;
  if (f.pin || f.ms >= HALT_MS || speed < STOPPED_SPEED) {
    if (!f.pin) { f.pin = { x: p.x, z: p.z }; emit(ctx, "stopped"); }
    game.setPlayerVelocity(0, 0);
    if (Math.hypot(p.x - f.pin.x, p.z - f.pin.z) > 0.5) {
      bridge.set(game.player("currState.loc.x"), f.pin.x);
      bridge.set(game.player("currState.loc.z"), f.pin.z);
    }
    return;
  }
  const k = Math.exp(-Math.min(dt, 100) / 1000 / HALT_TAU_S);
  game.setPlayerVelocity(p.vx * k, p.vz * k);
  f.wobbleIn -= dt;
  if (f.wobbleIn <= 0) {
    f.wobbleIn = rand(WOBBLE_MIN_MS, WOBBLE_MAX_MS);
    const share = clamp(speed / 1200, 0, 1);
    if (speed > 150) {
      // a shimmy: the kicks alternate sides, so the heading swings to and fro instead of wandering off
      f.side = -(f.side || (Math.random() < 0.5 ? -1 : 1));
      game.kickPlayer(f.side * WOBBLE_LAT * share * rand(0.5, 1), f.side * WOBBLE_SPIN * share * rand(0.5, 1), 0);
    }
  }
}

export default {
  id: ID,
  name: "Spike Strip",
  duration: 40,
  stack: "multi",            // triggered again while it runs: a second man, with his own timer (twice the strips)

  start(ctx) {
    const { bridge, state, game } = ctx;
    state.path = readPath(ctx);
    state.oneWay = bridge.num("common.RGameCommon::g_TrackID", 1) !== 1;
    state.phase = "loading";            // loading -> idle -> approach -> throw -> deployed -> retract -> after -> idle ...
    state.phaseMs = 0;
    state.nextAt = 0;
    state.man = null; state.attack = null; state.flat = null;
    state.segs = []; state.puffs = []; state.own = [];
    state.yaw = 0; state.placed = null; state.gy = 0; state.last = null;
    ensureAssets();
    sounds.load("tire");
    if (state.path.length < 4 || !game.isRacing()) {
      ctx.log?.("no road for a spike strip");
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
      if (loading.error) { ctx.log?.("spike strip assets: " + loading.error.message); ctx.engine.stopEffect(ctx); return; }
      if (!loading.head) return;
      heightAt(ctx, p.x, p.z);
      state.man = new StripMan(ctx, loading.head, (x, z) => heightAt(ctx, x, z));
      if (!state.man.ok || !spawnMeshes(ctx)) {
        ctx.log?.("spike strip meshes failed: " + game.getPhysics("lastError"));
        ctx.engine.stopEffect(ctx);
        return;
      }
      state.phase = "idle";
      state.nextAt = ctx.elapsedMs + FIRST_DELAY;
    }

    updatePuffs(ctx, dtMs);

    // driving over the strip (not while the game is putting the car back, and a jump of the car is a reset, not a crossing)
    const last = state.last;
    state.last = { x: p.x, z: p.z };
    // (the tyres can only burst once: while another activation has them flat, a strip is driven over harmlessly)
    const flatElsewhere = ctx.engine.instances(ID).some((c) => c !== ctx && c.state.flat);
    if (state.attack && !state.attack.hit && !out && !flatElsewhere && last && Math.hypot(p.x - last.x, p.z - last.z) < TELEPORT && crossed(ctx, last, p)) puncture(ctx, p);
    if (state.flat) flatStep(ctx, dtMs, p, out);

    // an attack that has begun, and the flat tyres, are played to their end
    if (["throw", "deployed", "retract"].includes(state.phase) || state.flat) ctx.durationMs += dtMs;
    if (state.phase === "idle") {
      if (ctx.elapsedMs >= state.nextAt && ctx.remainingMs > NO_NEW_ATTACK_MS && !out) spawnMan(ctx, p);
    } else if (state.attack) {
      stepAttack(ctx, dtMs, p, out);
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    for (const n of state.man?.propNumbers || []) game.dropProp(n);
    for (const n of state.own || []) game.dropProp(n);
    state.man = null; state.attack = null; state.flat = null; state.segs = []; state.puffs = [];
  },
};
