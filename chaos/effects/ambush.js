// Ambush - an M150A1 (an M113 armoured carrier with a TOW launcher on the roof, ambush-model.js) parks as far away as it can while
// still seeing you, turns to face you and fires a TOW missile at you.
//
// * Where: on any road of the level (also ones the race doesn't use, or that you have already driven through), the FARTHEST road spot
//   (up to MAX_DIST) with a clear line of sight from its launcher to your car where it is now: chaos/los.js tests lines against the
//   level's drawn meshes (buildings, hills, landmarks); the spots and that data are made by tools/ambush/los.py. The search tests spots
//   from the farthest in, a few milliseconds a frame, those AHEAD of the car first (the half of the level it is facing: you see the
//   vehicle there; only if none of them sees you are the ones behind used); among the first SEARCH_KEEP that see you, one that also sees
//   where you will be in PREDICT_S (straight on at your speed) is taken first. The vehicle appears at that spot's drive-in point (grass nearby, else further
//   along the road), drives to the spot (tracks: it can turn on the spot, and slows down for sharp turns) and turns to face you.
// * It fires the moment it is in position, facing you and still seeing you (never at a car closer than MIN_FIRE_DIST). If it has not
//   seen you for RELOCATE_MS it drives back out and another spot is searched for. The
//   missile (it accelerates to MISSILE_SPEED, ~4x the car's top speed) is aimed at where your car IS when it fires (no lead), so keep driving straight at it and
//   you meet it head on: swerve. It drops to the car's height and then follows the ground (FLY_H above it); it explodes on a wall
//   (chaos/los.js) and flies on FLIGHT_EXTRA beyond the aim point, so a car driving away along that line is still caught. Launch: bgm_71_tow.wav, a
//   flash and smoke at both ends of the launch tube; in flight the TOW's flight motor shows a flame on each side (its two side nozzles)
//   and leaves a smoke trail.
// * Fly-by (flyby.wav, its pass is at FLYBY_PASS_S into the clip, doppler baked in: it is played as recorded): started on the audio
//   clock so that its pass is heard at the moment the missile is nearest to your car (closest approach of the two paths; part-way in
//   if the missile is already closer than that). It plays to the end only if the missile goes past you; a hit cuts it off at the moment
//   of the hit, never after FLYBY_CUT_MAX_S (see stepFlyby), and so does the missile blowing up before it reaches you.
// * The hit itself is the Griefer trollface's (rocket-fx.js): your car blows up, one violation ("Is that what you do\rwhen Americans attack?!"), back on
//   the track 2.2 s later; a near miss shoves the car; a missile can also destroy the other effects' vehicles (targets.js).
// * Afterwards the vehicle turns and drives back to where it came from. Bumping into it bounces you off and is a violation, like a
//   Heavy Traffic car. It is itself a target: a Griefer trollface rocket destroys it (before it has fired, the ambush is off).
// * Repeats: after the vehicle has driven off (or was destroyed) the next ambush is looked for REPEAT_GAP_MS later, until the effect's timer
//   runs out. Then no new one starts; a missile in the air / the wreck is played out and a vehicle on the road drives off (WIND_DOWN_MAX_MS).
// * The missile steers slightly towards your car's current position (MISSILE_HOMING rad/s) until it is HOMING_MIN away.
// * Events: `ambush` ({ phase: "spawn" (distance) | "ready" | "fire" | "hit" | "destroyed" | "near" | "miss" | "leave" | "destroyed_vehicle", ... }).
//
// Meshes (game props): the vehicle four times (LOD_DIST: detailed ~4000 triangles near, ~2000 in between, ~1000 far away, and two boxes (20
// triangles) beyond 20000; none of them while it is out of the camera's view, see maybeInView; drawn single-
// sided, the light baked into their colours), the missile, its flames (one mesh: both side flames), the launch flashes, the fireball and smoke puffs. The vehicle and the missile are moved by the game's own tick (setMeshVelocity).

import { playerPose, maybeInView } from "../track.js";
import { loadLos } from "../los.js";
import { sounds } from "../sound.js";
import { collide } from "./heavy-traffic.js";
import { loadM150, towFlames, toWorld, farBox } from "./ambush-model.js";
import {
  PHYS, rad2deg, rand, clamp, setProp as set, heightAt, CAR_H, CAR_HALF_LEN, CAR_HALF_WID, HIT_PAD, spawnFx, dropFx, emitPuff, updatePuffs,
  placeFlame, launchRocket, flyRocket, haltRocket, stepExplosion, fireball, carWrecked, wreckStep, endWreck,
} from "./rocket-fx.js";

const ID = "ambush";

const VEH_SCALE = 1;                           // the model is 100 units a metre: ~460 long (the player's car is ~300)
const MISSILE_SCALE = 2.2;                     // the missile (1.1 m) is drawn bigger, so it can be seen coming
const FLAME = { len: 85, r: 13, angle: 0.62 }; // the flight motor's flames (missile model units), angled out from the axis (rad)
// nearer than LOD_DIST[0] the most detailed mesh is drawn, then the next, beyond the last the simplest (farBox(): two boxes, 24 triangles, for
// when it is a dozen pixels long; the ambush spot is often 20000+ away). Cost measured at 60 fps (headless Edge): ~4 us a triangle, i.e.
// ~+16 ms a frame for the detailed one, ~+7 ms for the middle one, ~+4 ms for the 930-triangle one. Out of the camera's view (behind the
// car, or off to the side beyond the picture) nothing of it is drawn at all (maybeInView).
const LOD_DIST = [2800, 12000, 20000];
const VIEW_RADIUS = 330;                        // the vehicle's bound (it is ~460 long) for that test
const MAX_DIST = 55000;                         // the farthest spot it takes
const MIN_DIST = 3000;                          // ... and the nearest
const VEH_EYE = 230, CAR_EYE = 80;              // line of sight: from this high above its spot (the launcher) to this high above your car
const PREDICT_S = 3.5;                          // a spot that also sees where you will be in this long is taken first ...
const SEARCH_KEEP = 12;                         // ... among this many of the farthest that see you now
const SEARCH_MS = 4;                            // time the search may take a frame
const RETRY_MS = 1000;                          // no spot sees you (a tunnel): searched again after this long
const LOS_EVERY_MS = 150;                       // while aiming, the line of sight is checked this often
const RELOCATE_MS = 4000;                       // it hasn't seen you for this long: it drives out and another spot is searched for
const DRIVE_SPEED = 1500, DRIVE_ACCEL = 1000, BRAKE = 1500;   // units/s, /s^2 (an M113 does ~18 m/s)
const TURN_RATE = 1.1, PIVOT_RATE = 1.4;       // rad/s: turning while driving / on the spot
const ARRIVE = 90;                             // close enough to the firing spot
const MIN_FIRE_DIST = 1200;                    // never fires at a car closer than this
const AIM_TOL = 0.04;                          // rad: it fires when facing you this closely
const TOO_CLOSE_MS = 8000;                     // you stopped closer than MIN_FIRE_DIST: it gives up after this long
const MISSILE_SPEED = 14000;                   // units/s: its top speed (the car's top speed is 3600)
const MISSILE_START = 3000, MISSILE_ACCEL = 12000;   // it leaves the tube at this speed and accelerates (units/s, units/s^2): top speed after ~0.9 s
const MISSILE_HOMING = 0.07, HOMING_MIN = 500;        // it steers towards your car's current position, at most this fast (rad/s; slight: a swerve still dodges it), until this close
const REPEAT_GAP_MS = [2500, 5000];                  // after an ambush is over, the next one is looked for after this long (random in range)
const MIN_START_LEFT_MS = 4000;                      // no new ambush starts when the timer has less than this left
const WIND_DOWN_MAX_MS = 15000;                      // after the timer: the shot in the air / the vehicle driving off may take this long to finish
const LAUNCH_REF = 2500, LAUNCH_MIN_GAIN = 0.05;     // the launch sound is full up to this far from the car, then falls off as 1/distance
// the missile flies on this far beyond where it was aimed (so a car driving away along that line is still caught), unless it hits a
// wall (chaos/los.js, walls only) or the ground first
const FLIGHT_EXTRA = 30000;
const DESCEND = 1400;                          // it drops from the launcher's height to the car's over this distance, then follows the ground
const FLY_H = 100;                             // ... at this height (it hits a car from 0 to ~135 high; it clears the Nurburgring's barriers)
const TUBE_LEN = 170;                          // the launch tube, back from the muzzle (vehicle model units)
const TRAIL_MS = 55;
const PUFFS = 22;
const FLYBY_PASS_S = 1.31;                     // flyby.wav: the missile passes you at this second of the clip
const FLYBY_CUT_MAX_S = 1.34;                  // a hit cuts it off at the latest here
const FLYBY_SCHEDULE_S = 0.15;                 // its start is scheduled this far ahead on the audio clock
const SURE_HIT_S = 0.15;                       // a hit this close and certain is cut off in advance, on the audio clock
const LAUNCH_GAIN = 0.95, FLYBY_GAIN = 1;
const BUMP_COOLDOWN_MS = 2000;
const FIRST_DELAY = 300;

const HIT = { event: "ambush", kind: "atgm", text: "Is that what you do\rwhen Americans attack?!" };

let loading = null;                            // { model, error }, shared by every activation
function ensureAssets() {
  if (loading) return loading;
  loading = { model: null, error: null };
  loadM150().then((m) => { loading.model = m; }, (e) => { loading.error = e; console.warn("[chaos] m150:", e); });
  return loading;
}

const wrap = (a) => ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
const turnTo = (cur, target, step) => cur + clamp(wrap(target - cur), -step, step);
const yawTo = (fx, fz, tx, tz) => Math.atan2(-(tx - fx), -(tz - fz));      // the meshes face -z: rotationY = atan2(-dx, -dz)
const event = (ctx, detail) => ctx.engine.dispatchEvent(new CustomEvent("ambush", { detail }));

// -- meshes -----------------------------------------------------------------------------------------------------------------------
function buildMeshes(ctx, model) {
  const { game, state } = ctx;
  const own = [];
  const make = (m, pal) => { const n = game.spawnProp(m.verts, m.tris, pal); if (n >= 0) { own.push(n); set(ctx, n, "visible", false); } return n; };
  const v = {
    lods: [...model.lods.map((l) => make(l, model.pal)), make(farBox(model.size), model.pal)],     // (the last is the two-box impostor)
    missile: make(model.missile, model.pal),
    flames: -1,
    own,
  };
  const fl = towFlames(model.nozzles, FLAME);
  v.flames = make(fl, fl.pal);
  for (const n of v.lods) { set(ctx, n, "scale", VEH_SCALE); game.setPropSingleSided(n); }   // (back faces culled: no fighting with the front ones)
  set(ctx, v.missile, "scale", MISSILE_SCALE);
  set(ctx, v.flames, "scale", MISSILE_SCALE);
  state.mesh = v;
  return own.every((n) => n >= 0) && own.length === model.lods.length + 3;   // the vehicle's levels of detail and its impostor, the missile, its flames
}

/** Puts the vehicle's mesh (the one for this distance) where state.veh is, turned to its heading and tilted to the ground. */
function placeVehicle(ctx, p) {
  const { state } = ctx;
  const v = state.veh, m = state.mesh;
  const half = state.size.len / 2 * VEH_SCALE;
  const sy = Math.sin(v.yaw), cy = Math.cos(v.yaw);
  const hf = heightAt(ctx, v.x - sy * half, v.z - cy * half), hb = heightAt(ctx, v.x + sy * half, v.z + cy * half);
  v.y = Math.max(heightAt(ctx, v.x, v.z), (hf + hb) / 2);
  v.pitch = Math.atan2(hf - hb, 2 * half);
  const d = Math.hypot(p.x - v.x, p.z - v.z);
  let lod = LOD_DIST.findIndex((r) => d < r);
  if (lod < 0) lod = LOD_DIST.length;
  // not in the camera's picture: no mesh drawn (it keeps moving: the game moves all of them by their velocity)
  const show = maybeInView(p, v.x, v.z, VIEW_RADIUS) ? m.lods[Math.min(lod, m.lods.length - 1)] : null;
  if (show != null) {
    set(ctx, show, "y", v.y);
    set(ctx, show, "rotationY", v.yaw * rad2deg);
    set(ctx, show, "rotationX", v.pitch * rad2deg);
  }
  if (v.shown !== show) {
    if (show != null) set(ctx, show, "visible", true);
    if (v.shown != null) set(ctx, v.shown, "visible", false);
    v.shown = show;
  }
}

/** The vehicle meshes (all its levels of detail) move by themselves at the vehicle's speed and heading (the game moves them in step with its ticks). */
function moveVehicle(ctx) {
  const { game, state } = ctx;
  const v = state.veh;
  const vx = -Math.sin(v.yaw) * v.speed, vz = -Math.cos(v.yaw) * v.speed;
  if (v.vx === vx && v.vz === vz) return;
  v.vx = vx; v.vz = vz;
  for (const n of state.mesh.lods) game.setMeshVelocity(1, n, vx, vz);
}

function teleportVehicle(ctx, x, z) {
  for (const n of ctx.state.mesh.lods) { set(ctx, n, "x", x); set(ctx, n, "z", z); }
}

function hideVehicle(ctx) {
  const { game, state } = ctx;
  for (const n of state.mesh.lods) { game.setMeshVelocity(1, n, 0, 0); set(ctx, n, "visible", false); }
  if (state.veh) state.veh.shown = null;
}

// -- the ambush -------------------------------------------------------------------------------------------------------------------
/** Starts the search for a spot (see search()): every spot within MIN_DIST..MAX_DIST, the farthest first. */
function startSearch(ctx, p) {
  const { state } = ctx;
  const eye = heightAt(ctx, p.x, p.z) + CAR_EYE;
  const sp = Math.hypot(p.vx, p.vz) * 12;
  const fx = p.x + p.vx * 12 * PREDICT_S, fz = p.z + p.vz * 12 * PREDICT_S;     // straight on at your speed
  const cands = [];
  const hl = Math.hypot(p.hx, p.hz) || 1, hx = p.hx / hl, hz = p.hz / hl;
  for (const s of state.los.spots) {
    const d = Math.hypot(s.x - p.x, s.z - p.z);
    // front: the spot is ahead of the car (in the half of the level the car is facing), where you can see the vehicle arrive
    if (d >= MIN_DIST && d <= MAX_DIST) cands.push({ s, d, front: (s.x - p.x) * hx + (s.z - p.z) * hz > 0 });
  }
  cands.sort((a, b) => (b.front - a.front) || (b.d - a.d));        // spots in front first, the farthest first within each
  state.search = { cands, i: 0, found: [], p: { x: p.x, y: eye, z: p.z }, f: sp > 200 ? { x: fx, y: heightAt(ctx, fx, fz) + CAR_EYE, z: fz } : null };
  state.phase = "search"; state.phaseMs = 0;
}

/** Tests spots for a few ms; true when it has picked one (state.pick) or run out (state.pick null). */
function search(ctx) {
  const { state } = ctx;
  const S = state.search, los = state.los;
  const t0 = performance.now();
  while (S.i < S.cands.length && S.found.length < SEARCH_KEEP && performance.now() - t0 < SEARCH_MS) {
    const c = S.cands[S.i++], s = c.s;
    if (los.clear(s.x, s.y + VEH_EYE, s.z, S.p.x, S.p.y, S.p.z)) S.found.push(c);
  }
  if (S.i < S.cands.length && S.found.length < SEARCH_KEEP) return false;
  const f = S.f;
  // a spot in front of the car if there is any (the search went through those first); among them one that also sees where you will be
  const pool = S.found.some((c) => c.front) ? S.found.filter((c) => c.front) : S.found;
  state.pick = (f && pool.find((c) => los.clear(c.s.x, c.s.y + VEH_EYE, c.s.z, f.x, f.y, f.z))) || pool[0] || null;
  return true;
}

/** The vehicle appears at the picked spot's drive-in point, facing the spot. */
function spawnAt(ctx, p, c) {
  const { state } = ctx;
  const s = c.s;
  state.spot = s;
  state.exit = { x: s.ax, z: s.az };
  state.veh = { x: s.ax, z: s.az, y: 0, yaw: yawTo(s.ax, s.az, s.x, s.z), pitch: 0, speed: 0, vx: null, vz: null, shown: null };
  state.unseenMs = 0; state.losAt = -1e9; state.losOk = false;
  teleportVehicle(ctx, s.ax, s.az);
  moveVehicle(ctx);
  placeVehicle(ctx, p);
  state.phase = "drive"; state.phaseMs = 0;
  ctx.log?.(`ambush: spot ${Math.round(c.d)} away (${state.search.i} tested)`);
  event(ctx, { phase: "spawn", distance: Math.round(c.d) });
}

/** Can the launcher see your car now? (checked every LOS_EVERY_MS) */
function seesYou(ctx, p) {
  const { state } = ctx;
  if (ctx.elapsedMs - state.losAt >= LOS_EVERY_MS) {
    const v = state.veh;
    state.losAt = ctx.elapsedMs;
    state.losOk = state.los.clear(v.x, v.y + VEH_EYE, v.z, p.x, heightAt(ctx, p.x, p.z) + CAR_EYE, p.z);
  }
  return state.losOk;
}

/** Drives towards (tx, tz) (turning as tracks do, slowing for sharp turns) and stops there. Returns true when it has arrived. */
function driveTo(ctx, dt_s, tx, tz) {
  const v = ctx.state.veh;
  const d = Math.hypot(tx - v.x, tz - v.z);
  if (d < ARRIVE && v.speed < 200) { v.speed = 0; return true; }
  const err = wrap(yawTo(v.x, v.z, tx, tz) - v.yaw);
  v.yaw += clamp(err, -(v.speed > 50 ? TURN_RATE : PIVOT_RATE) * dt_s, (v.speed > 50 ? TURN_RATE : PIVOT_RATE) * dt_s);
  const c = Math.max(0, Math.cos(err));
  const want = Math.min(DRIVE_SPEED * c * c, Math.sqrt(2 * BRAKE * Math.max(0, d - ARRIVE / 2)));
  v.speed = want > v.speed ? Math.min(want, v.speed + DRIVE_ACCEL * dt_s) : Math.max(want, v.speed - BRAKE * dt_s);
  return false;
}

function fire(ctx, p) {
  const { state } = ctx;
  const v = state.veh, m = state.model, fx = state.fx;
  const muzzle = toWorld(v, v.yaw, v.pitch, ...m.muzzle.map((c) => c * VEH_SCALE));
  const aim = { x: p.x, y: heightAt(ctx, p.x, p.z) + CAR_H, z: p.z };         // where the car is now: no lead
  const yaw = yawTo(muzzle.x, muzzle.z, aim.x, aim.z);
  const hd = Math.hypot(aim.x - muzzle.x, aim.z - muzzle.z);
  const pitch = Math.atan2(aim.y - muzzle.y, Math.min(DESCEND, hd * 0.5)) / 2;     // the launch angle (the drop is steepest half-way)
  const half = m.missileLen / 2 * MISSILE_SCALE;
  const c = toWorld(muzzle, yaw, pitch, 0, 0, -half);                           // the missile's middle: its tail at the muzzle
  const n = state.mesh.missile;
  set(ctx, n, "x", c.x); set(ctx, n, "y", c.y); set(ctx, n, "z", c.z);
  set(ctx, n, "rotationY", yaw * rad2deg); set(ctx, n, "rotationX", pitch * rad2deg);
  set(ctx, n, "visible", true);
  // it drops from the launcher to the car's height over the first DESCEND (smoothly) and then keeps CAR_H above the ground under it: a
  // straight line from the roof to the far aim point would pass over a car that drives towards it, and a level one hits the next crest
  const y0 = c.y, drop = Math.min(DESCEND, hd * 0.5);
  const profile = (s, x, z) => { const k = Math.min(1, s / drop), e = k * k * (3 - 2 * k); return y0 + (heightAt(ctx, x, z) + FLY_H - y0) * e; };
  const range = hd + FLIGHT_EXTRA;
  const los = state.los;
  const blocked = (x0, y0, z0, x1, y1, z1) => !los.clear(x0, y0, z0, x1, y1, z1, true);
  const { dir } = launchRocket(ctx, n, c, yaw, 0, MISSILE_START, range, [state.mesh.flames], ctx.key,
    { car: p, profile, blocked, accel: MISSILE_ACCEL, maxSpeed: MISSILE_SPEED, homing: MISSILE_HOMING, homingMin: HOMING_MIN, maxS: range / MISSILE_START + 1 });
  // the flames go with it, moved by the game's tick too (written by the page every frame, they lagged behind the missile on some frames)
  const fl = state.mesh.flames;
  set(ctx, fl, "x", c.x); set(ctx, fl, "y", c.y); set(ctx, fl, "z", c.z);
  ctx.game.setMeshVelocity(1, fl, dir.x * MISSILE_START, dir.z * MISSILE_START);
  // the launch: a flash out of the front of the tube and the back-blast out of the rear, smoke at both
  const back = toWorld(v, v.yaw, v.pitch, m.muzzle[0] * VEH_SCALE, m.muzzle[1] * VEH_SCALE, (m.muzzle[2] + TUBE_LEN) * VEH_SCALE);
  placeFlame(ctx, fx.flash, muzzle.x, muzzle.y, muzzle.z, yaw + Math.PI, -pitch, 3.2);
  placeFlame(ctx, fx.blast, back.x, back.y, back.z, v.yaw, -v.pitch, 4.5);
  state.blastMs = 160;
  for (let i = 0; i < 3; i++) {
    emitPuff(ctx, muzzle.x + rand(-20, 20), muzzle.y + rand(-10, 20), muzzle.z + rand(-20, 20), 70 + i * 20, 900 + i * 200, 25, 1.8);
    const k = 40 + i * 70;
    emitPuff(ctx, back.x + Math.sin(v.yaw) * k + rand(-25, 25), back.y + rand(-10, 20), back.z + Math.cos(v.yaw) * k + rand(-25, 25), 90 + i * 25, 1100 + i * 200, 30, 1.8);
  }
  // quieter the farther the vehicle is from your car (a launch from 25000 away is a distant thump)
  const fireDist = Math.hypot(p.x - muzzle.x, p.z - muzzle.z);
  sounds.play("bgm_71_tow", { gain: clamp(LAUNCH_GAIN * LAUNCH_REF / Math.max(LAUNCH_REF, fireDist), LAUNCH_MIN_GAIN, LAUNCH_GAIN) });
  state.flyby = null;
  ctx.log?.(`ambush: fire at ${Math.round(Math.hypot(p.x - v.x, p.z - v.z))}`);
  event(ctx, { phase: "fire", distance: Math.round(Math.hypot(p.x - v.x, p.z - v.z)) });
}

/** The missile's flames (flickering) and smoke trail, every frame of its flight. */
function dressMissile(ctx, r, dt) {
  const { state } = ctx;
  const f = state.mesh.flames;
  const step = Math.hypot(r.x - r.prev.x, r.z - r.prev.z);
  if (step > 1) r.pitch = Math.atan2(r.y - r.prev.y, step);                   // nose along the flight path (it levels out)
  set(ctx, r.n, "rotationX", r.pitch * rad2deg);
  set(ctx, f, "y", r.y);                                                      // (x / z: moved by the game, with the missile)
  set(ctx, f, "rotationY", r.yaw * rad2deg); set(ctx, f, "rotationX", r.pitch * rad2deg);
  set(ctx, f, "scale", MISSILE_SCALE * rand(0.85, 1.15));
  if (!r.flamesOn) { set(ctx, f, "visible", true); r.flamesOn = true; }
  r.trail += dt;
  if (r.trail >= TRAIL_MS) {
    r.trail = 0;
    r.side = -(r.side || 1);
    const nz = state.model.nozzles;
    const q = toWorld(r, r.yaw, r.pitch, nz[0] * r.side * MISSILE_SCALE, nz[1] * MISSILE_SCALE, (nz[2] + FLAME.len * 0.7) * MISSILE_SCALE);
    emitPuff(ctx, q.x, q.y, q.z, 22 * MISSILE_SCALE, 900, 8, 1.6);
  }
}

/**
 * flyby.wav, lined up with the missile: the clip is played as recorded (its doppler is baked in; changing its speed to keep it in step
 * bent the pitch), so it is started once, at the right moment: scheduled on the audio clock FLYBY_SCHEDULE_S ahead (not a frame late),
 * so that its pass (FLYBY_PASS_S) is HEARD (output latency included) at the missile's closest approach to the car, predicted from the
 * two velocities, plus the picture's lag behind the physics (smooth motion). A missile already closer than that at launch starts it
 * part-way in. A certain hit cuts it at the moment of contact,
 * again on the audio clock (the hit test itself can be a frame late), and never later than FLYBY_CUT_MAX_S into the clip.
 */
function stepFlyby(ctx, p) {
  const { state } = ctx;
  const r = state.rocket;
  const dx = p.x - r.x, dz = p.z - r.z;
  // the missile is still accelerating: use its average speed over the time left (a few iterations settle it)
  let avg = r.speed, wx = 0, wz = 0, w2 = 1, tPass = 0;
  for (let i = 0; i < 4; i++) {
    wx = p.vx * 12 - r.dir.x * avg; wz = p.vz * 12 - r.dir.z * avg;        // the car's velocity relative to the missile
    w2 = wx * wx + wz * wz || 1;
    tPass = -(dx * wx + dz * wz) / w2;                                      // s until they are nearest
    if (tPass <= 0) break;
    const tAcc = Math.max(0, (MISSILE_SPEED - r.speed) / MISSILE_ACCEL);
    avg = tPass <= tAcc ? r.speed + MISSILE_ACCEL * tPass / 2
      : (r.speed * tAcc + MISSILE_ACCEL * tAcc * tAcc / 2 + MISSILE_SPEED * (tPass - tAcc)) / tPass;
  }
  if (!state.flyby) {
    // s from now until the clip has to start; the picture runs ctx.game.displayLagMs() behind the physics (smooth motion), so the pass
    // you see is that much later (a hit is still cut at the real contact, with the explosion)
    const lead = tPass - FLYBY_PASS_S - sounds.latency() + ctx.game.displayLagMs() / 1000;
    if (lead > FLYBY_SCHEDULE_S) return;
    state.flyby = { h: sounds.play("flyby", { gain: FLYBY_GAIN, delay: Math.max(0, lead), offset: Math.max(0, -lead) }), passed: false };
  }
  const fb = state.flyby;
  if (fb.passed) return;
  if (tPass <= 0) { fb.passed = true; fb.passHeard = fb.h.position(); return; }   // (passHeard: for testing, ~FLYBY_PASS_S)
  // a hit that is certain (the paths pass well inside the car's reach) within the next moment
  const tTouch = tPass - (CAR_HALF_LEN + HIT_PAD) / Math.sqrt(w2);         // s until the missile reaches the car's front
  const miss = Math.hypot(dx + wx * tPass, dz + wz * tPass);
  const played = fb.h.played();
  if (!fb.cutSet && played != null && tTouch > 0 && tTouch < SURE_HIT_S && miss < (CAR_HALF_WID + HIT_PAD) * 0.75) {
    const cut = clamp(Math.min(tTouch, FLYBY_CUT_MAX_S - played), 0, 1);
    fb.h.stopIn(cut);
    fb.cutSet = true;
    fb.cutAt = played + cut;
  }
}

/** The missile exploded (`result` from explode()): the fly-by is cut off unless the missile had gone past the car. */
function missileDone(ctx, result, p, r) {
  const { state } = ctx;
  const fb = state.flyby;
  const past = (p.x - r.x) * r.dir.x + (p.z - r.z) * r.dir.z < 0;           // the car is behind the missile
  state.flybyEnd = fb && { result, past, played: fb.h.played(), cutAt: fb.cutAt };   // (for testing: where the clip was when it went off)
  if (fb && (result === "hit" || !past)) { fb.h.stop(); state.flyby = null; }
}

/** It drives back to where it came from; `relocate`: then it looks for another spot (it never got a shot at you). */
function startLeaving(ctx, relocate = false) {
  const { state } = ctx;
  state.relocate = relocate;
  state.phase = "leave"; state.phaseMs = 0;
  event(ctx, { phase: "leave", relocate });
}

/** The vehicle was destroyed (a Griefer trollface rocket). */
function destroyVehicle(ctx) {
  const { state } = ctx;
  if (!state.veh || state.phase === "wrecked") return;
  hideVehicle(ctx);
  fireball(ctx, state.veh.x, state.veh.y + 120, state.veh.z, 2);
  state.phase = "wrecked"; state.phaseMs = 0;
  event(ctx, { phase: "destroyed_vehicle" });
}

function bump(ctx, p) {
  const { state } = ctx;
  const v = state.veh;
  const car = { x: v.x, z: v.z, hx: -Math.sin(v.yaw), hz: -Math.cos(v.yaw), l: state.size.len * VEH_SCALE, w: state.size.wid * VEH_SCALE, speed: v.speed };
  if (!collide(ctx, car, p)) return;
  const now = performance.now();
  if (now - (state.lastBump ?? -1e9) < BUMP_COOLDOWN_MS) return;
  state.lastBump = now;
  ctx.engine.violations.report("traffic");
}

function stepVehicle(ctx, dt, p, out) {
  const { state } = ctx;
  const v = state.veh;
  const dt_s = dt / 1000;
  state.phaseMs += dt;
  // where the game has moved it
  v.x = ctx.bridge.num(`${PHYS}::props.${state.mesh.lods[0]}.x`, v.x);
  v.z = ctx.bridge.num(`${PHYS}::props.${state.mesh.lods[0]}.z`, v.z);
  const dist = Math.hypot(p.x - v.x, p.z - v.z);
  const facing = wrap(yawTo(v.x, v.z, p.x, p.z) - v.yaw);

  switch (state.phase) {
    case "drive":
      if (driveTo(ctx, dt_s, state.spot.x, state.spot.z)) { state.phase = "aim"; state.phaseMs = 0; event(ctx, { phase: "ready" }); }
      break;
    case "aim": {
      v.speed = 0;
      v.yaw = turnTo(v.yaw, yawTo(v.x, v.z, p.x, p.z), PIVOT_RATE * dt_s);
      if (dist < MIN_FIRE_DIST && state.phaseMs > TOO_CLOSE_MS) { startLeaving(ctx); break; }   // (you stopped right in front of it)
      const sees = seesYou(ctx, p);
      state.unseenMs = sees ? 0 : state.unseenMs + dt;
      if (state.unseenMs > RELOCATE_MS) { startLeaving(ctx, true); break; }
      // it fires as soon as it faces you and sees you: as far away as it can
      if (!out && !carWrecked(ctx) && sees && Math.abs(facing) < AIM_TOL && dist > MIN_FIRE_DIST) {
        fire(ctx, p);
        state.phase = "fired"; state.phaseMs = 0;
      }
      break;
    }
    case "fired":
      v.speed = 0;
      if (!state.rocket && !state.explo && state.phaseMs > 400) startLeaving(ctx);
      break;
    case "leave":
      if (driveTo(ctx, dt_s, state.exit.x, state.exit.z)) state.phase = "gone";
      break;
  }
  moveVehicle(ctx);
  placeVehicle(ctx, p);
  if (!out && !state.wreck) bump(ctx, p);
}

export default {
  id: ID,
  name: "Ambush",
  duration: 40,
  stack: "multi",            // triggered again while it runs: a second vehicle, with its own timer (twice the ambushes)

  start(ctx) {
    const { state, game, bridge } = ctx;
    state.phase = "loading";            // loading -> idle -> search -> drive -> aim -> fired -> leave -> gone (or wrecked); aim -> leave -> idle (relocate)
    state.los = null;
    loadLos(bridge.num("common.RGameCommon::g_TrackID", 1)).then((l) => { state.los = l || false; });
    state.phaseMs = 0;
    state.mesh = null; state.fx = null; state.veh = null; state.rocket = null; state.explo = null; state.wreck = null; state.crash = null;
    state.flyby = null; state.blastMs = 0; state.gy = 0; state.totalMs = 0;
    ensureAssets();
    for (const s of ["bgm_71_tow", "flyby", "rpg_explosion"]) sounds.load(s);
    ctx.engine.targets.provide(ctx.key, () => {
      const v = state.veh;
      if (!v || !["drive", "aim", "fired", "leave"].includes(state.phase)) return [];
      return [{ key: v, x: v.x, z: v.z, hx: -Math.sin(v.yaw), hz: -Math.cos(v.yaw), halfLen: state.size.len / 2 * VEH_SCALE, halfWid: state.size.wid / 2 * VEH_SCALE, hit: () => destroyVehicle(ctx) }];
    });
    if (!game.isRacing()) state.phase = "none";
  },

  tick(ctx, dtMs) {
    const { bridge, game, state } = ctx;
    if (state.phase === "none") { ctx.engine.stopEffect(ctx); return; }
    if (!game.isRacing()) return;
    const p = playerPose(ctx);
    const out = bridge.get(game.player("isCarOut")) === true;

    if (state.phase === "loading") {
      if (loading.error) { ctx.log?.("ambush model: " + loading.error.message); ctx.engine.stopEffect(ctx); return; }
      if (!loading.model || state.los === null) return;
      if (state.los === false) { ctx.log?.("no line-of-sight data for this track"); ctx.engine.stopEffect(ctx); return; }
      state.model = loading.model;
      state.size = loading.model.size;
      if (!buildMeshes(ctx, loading.model) || !spawnFx(ctx, ["flash", "blast"], undefined, PUFFS)) {
        ctx.log?.("ambush meshes failed: " + game.getPhysics("lastError"));
        ctx.engine.stopEffect(ctx);
        return;
      }
      state.phase = "idle";
      state.nextAt = ctx.elapsedMs + FIRST_DELAY;
    }

    state.totalMs += dtMs;
    updatePuffs(ctx, dtMs);
    stepExplosion(ctx, dtMs);
    if (state.blastMs > 0) {
      state.blastMs -= dtMs;
      if (state.blastMs <= 0) { set(ctx, state.fx.flash, "visible", false); set(ctx, state.fx.blast, "visible", false); }
    }
    if (state.rocket) {
      const r = state.rocket;
      stepFlyby(ctx, p);
      const result = flyRocket(ctx, dtMs, p, out, (rr, dt) => dressMissile(ctx, rr, dt), HIT);
      if (result) missileDone(ctx, result, p, r);
    }
    wreckStep(ctx, dtMs, p, out);
    state.crash?.tick(dtMs);

    // Ambushes repeat until the timer runs out (the engine ends the effect then). Once it has, nothing new starts: a missile in the
    // air, the explosion and the wreck are played out, and a vehicle still on the road drives off (at most WIND_DOWN_MAX_MS more).
    const nominalMs = ctx.effect.duration * 1000;
    const left = nominalMs - ctx.elapsedMs;
    const timeUp = left <= 0;
    const busy = state.rocket || state.explo || state.wreck;
    const onScene = ["drive", "aim", "fired", "leave"].includes(state.phase);
    // (the engine stops the effect when its remaining time is 0, worked out before this tick: extend it ahead of the end)
    const keepAlive = () => {
      if (ctx.elapsedMs >= nominalMs + WIND_DOWN_MAX_MS) return;
      ctx.durationMs = Math.max(ctx.durationMs, ctx.elapsedMs + 1000);
      ctx.remainingMs = ctx.durationMs - ctx.elapsedMs;
    };
    if (left < 1500 && (busy || onScene || state.phase === "search")) keepAlive();
    if (timeUp && state.phase !== "leave" && (state.phase === "drive" || state.phase === "aim")) startLeaving(ctx);
    if (timeUp && !busy && !onScene) { ctx.engine.stopEffect(ctx); return; }

    if (state.phase === "idle") {
      if (!timeUp && left > MIN_START_LEFT_MS && ctx.elapsedMs >= state.nextAt && !out && !state.wreck) startSearch(ctx, p);
      return;
    }
    if (state.phase === "search") {
      if (timeUp) { state.phase = "idle"; return; }
      if (search(ctx)) {
        if (state.pick) spawnAt(ctx, p, state.pick);
        else { ctx.log?.("ambush: no spot sees you"); state.phase = "idle"; state.nextAt = ctx.elapsedMs + RETRY_MS; }
      }
      return;
    }
    if (onScene) stepVehicle(ctx, dtMs, p, out);
    else state.phaseMs += dtMs;

    // the vehicle has gone (drove off after its shot, or never saw you) or was destroyed: the next ambush is looked for after a pause
    if (state.phase === "gone" || (state.phase === "wrecked" && state.phaseMs > 1500 && !busy)) {
      hideVehicle(ctx);
      state.veh = null;
      state.phase = "idle";
      state.nextAt = ctx.elapsedMs + (state.relocate ? 0 : rand(...REPEAT_GAP_MS));
      state.relocate = false;
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    ctx.engine.targets.withdraw(ctx.key);
    endWreck(ctx);
    state.crash?.finish();
    state.flyby?.h.stop();
    haltRocket(ctx);
    if (state.mesh) for (const n of state.mesh.own) { game.setMeshVelocity(1, n, 0, 0); game.dropProp(n); }
    dropFx(ctx);
    state.mesh = null; state.rocket = null; state.veh = null;
  },
};
