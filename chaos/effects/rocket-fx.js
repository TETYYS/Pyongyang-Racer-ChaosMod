// Rockets, explosions and the wreck of your car, shared by the effects that shoot at you: Griefer trollface (assault.js, an RPG-7) and
// Ambush (ambush.js, a TOW missile from an M150).
//
// Everything works on the effect's ctx.state, under these names:
//   state.fx      the effect meshes from spawnFx(): named flames, a fireball (core + shell) and a pool of smoke puffs
//   state.rocket  the rocket in flight (launchRocket() .. explode()), null when there is none
//   state.explo   the fireball now growing / shrinking (stepExplosion)
//   state.wreck   your car blown up (blowUpCar .. endWreck); state.crash = its WheelCrash (the wheels that fly off)
//   state.gy      the last ground height read (heightAt)
//
// A rocket flies in a straight line (the game moves its mesh by itself with setMeshVelocity, the height is written every frame),
// is hit-tested every frame along its path against your car and every vehicle registered in engine.targets (targets.js), and
// explodes on the first one it reaches, on the ground, or when it has flown `range`. See explode() for what an explosion does.

import { sounds } from "../sound.js";
import { WheelCrash } from "../wheel-crash.js";
import { icosphere, flame } from "./assault-model.js";

export const PHYS = "chaosmod.CarPhysics";
export const rad2deg = 180 / Math.PI;
export const rand = (lo, hi) => lo + Math.random() * (hi - lo);
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const CAR_H = 55;                              // aim at this height above the ground under the car
export const CAR_HALF_LEN = 110, CAR_HALF_WID = 72;   // the player's car, as in heavy-traffic.js
export const HIT_PAD = 45; const HIT_H = 110;                     // a rocket's reach beyond the car's body; and how far above / below the car's middle it can be
const BLAST_R = 380;                                  // a rocket exploding this close to the car's middle (on the ground) shoves it
const CAR_BLAST = 1.7;                                // a car that is hit blows up in a fireball this much bigger
const TARGET_H = 45;                                  // the other vehicles' middle, above the ground
const WRECK_MS = 2200, WRECK_HALT_TAU_S = 0.18;       // your car stays gone this long, then is put back on the track
const NEAR_LAT = 35, NEAR_SPIN = 3;                   // a near miss
const FLIGHT_MAX_S = 5;
const GROUND_PAD = 8;
const PUFFS = 14;

export const setProp = (ctx, n, prop, v) => ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v);

export function heightAt(ctx, x, z) {
  const y = ctx.bridge.call(ctx.game.client("m_Terrain.GetHeightInfo"), [x, z]);
  if (typeof y === "number") ctx.state.gy = y;
  return ctx.state.gy ?? 0;
}

// -- effect meshes ----------------------------------------------------------------------------------------------------------------
/**
 * Makes the effect meshes (all hidden): one flame mesh per name in `flames` (state.fx[name]; base at the origin, trailing along +z,
 * `flameMesh` = assault-model.js flame() unless given), the fireball and `puffs` smoke puffs. Returns false if a mesh failed.
 */
export function spawnFx(ctx, flames, flameMesh = flame(), puffs = PUFFS) {
  const { game, state } = ctx;
  const own = [];
  const make = (m, pal) => { const n = game.spawnProp(m.verts, m.tris, pal); if (n >= 0) { own.push(n); setProp(ctx, n, "visible", false); } return n; };
  const fx = { core: make(icosphere(1), [0xffe680]), shell: make(icosphere(1), [0xff6a10]), puffs: [], own };
  for (const name of flames) fx[name] = make(flameMesh, flameMesh.pal);
  for (let i = 0; i < puffs; i++) {
    const n = make(icosphere(0), [0x6b6862]);
    fx.puffs.push({ n, age: 1, life: 1, s0: 1, y: 0, rise: 0, grow: 1.5 });
  }
  fx.ok = [fx.core, fx.shell, ...flames.map((k) => fx[k]), ...fx.puffs.map((p) => p.n)].every((n) => n >= 0);
  state.fx = fx;
  return fx.ok;
}

/** Drops the meshes spawnFx() made. */
export function dropFx(ctx) {
  for (const n of ctx.state.fx?.own || []) ctx.game.dropProp(n);
  ctx.state.fx = null;
}

export function emitPuff(ctx, x, y, z, s0, lifeMs, rise = 0, grow = 1.5) {
  const fx = ctx.state.fx;
  let p = fx.puffs.find((q) => q.age >= q.life);
  if (!p) p = fx.puffs.reduce((a, b) => (a.age / a.life > b.age / b.life ? a : b));   // none free: reuse the oldest
  Object.assign(p, { age: 0, life: lifeMs, s0, y, rise, grow });
  setProp(ctx, p.n, "x", x); setProp(ctx, p.n, "y", y); setProp(ctx, p.n, "z", z);
  setProp(ctx, p.n, "scale", s0 * 0.5);
  setProp(ctx, p.n, "visible", true);
}

export function updatePuffs(ctx, dt) {
  for (const p of ctx.state.fx.puffs) {
    if (p.age >= p.life) continue;
    p.age += dt;
    if (p.age >= p.life) { setProp(ctx, p.n, "visible", false); continue; }
    const k = p.age / p.life;
    p.y += p.rise * dt / 1000;
    setProp(ctx, p.n, "scale", Math.max(0.5, p.s0 * (0.5 + p.grow * k) * (1 - k * k * k)));
    if (p.rise) setProp(ctx, p.n, "y", p.y);
  }
}

/** Places a flame mesh (base at its origin, trailing along +z) behind something that points along (yaw, pitch). */
export function placeFlame(ctx, n, x, y, z, yaw, pitch, scale) {
  setProp(ctx, n, "x", x); setProp(ctx, n, "y", y); setProp(ctx, n, "z", z);
  setProp(ctx, n, "rotationY", yaw * rad2deg); setProp(ctx, n, "rotationX", pitch * rad2deg);
  setProp(ctx, n, "scale", scale);
  setProp(ctx, n, "visible", true);
}

// -- the rocket -------------------------------------------------------------------------------------------------------------------
/**
 * Sends prop `n` (a rocket mesh, nose towards -z) from `from` ({x, y, z}) along (yaw, pitch) (radians; yaw as atan2(-dx, -dz),
 * pitch + = up) at `speed` units/s. It explodes after flying `range` (horizontally) at the latest. `flames` = props hidden with it,
 * `owner` = the firing effect's id (its own registered vehicles are not hit). Extra fields in `more` are kept on state.rocket; among them
 * `profile(travelled, x, z)` = its height after flying `travelled` (horizontally) to (x, z), instead of the straight line along `pitch`;
 * `accel` (units/s^2) + `maxSpeed` = it speeds up from `speed` to maxSpeed in flight (r.speed is its current speed; flyRocket writes
 * the new velocity to the rocket and its flames every frame); `homing` (rad/s) = it turns towards your car at most this fast (not
 * once it is closer than `homingMin`, nor after it has passed you; the rocket's yaw and flight direction follow, the flames' yaw is up to dress());
 * `maxS` = its longest flight in seconds (FLIGHT_MAX_S if not given); `blocked(x0, y0, z0, x1, y1, z1)` = true if something (a wall)
 * is in the way of this frame's flight: it explodes there.
 */
export function launchRocket(ctx, n, from, yaw, pitch, speed, range, flames = [], owner = null, more = {}) {
  const cp = Math.cos(pitch);
  const dir = { x: -Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp };
  const h = Math.hypot(dir.x, dir.z);
  const p = more.car || { x: from.x, z: from.z };
  ctx.state.rocket = {
    n, x0: from.x, z0: from.z, y0: from.y, dir, yaw, pitch, slope: dir.y / h, t: 0, trail: 0, speed, range, flames, owner,
    prev: { x: from.x, z: from.z, y: from.y, cx: p.x, cz: p.z }, x: from.x, z: from.z, y: from.y, ...more,
  };
  ctx.game.setMeshVelocity(1, n, dir.x * speed, dir.z * speed);   // the horizontal part of the speed along `dir` (the height is written by flyRocket)
  return ctx.state.rocket;
}

/**
 * Flies state.rocket one frame: reads where the game has moved it, writes its height, calls `dress(r, dt)` (flames, smoke trail),
 * hit-tests it against your car and the registered vehicles along its path since the last frame and explodes it when it should
 * (`hitOpts` as for explode()). Returns explode()'s result when it exploded, else null.
 */
export function flyRocket(ctx, dt, p, out, dress, hitOpts) {
  const { bridge, state } = ctx;
  const r = state.rocket;
  r.t += dt / 1000;
  // (the game moves the meshes at the velocity last written, so a change of speed or heading is written to the rocket and its flames)
  let moved = false;
  if (r.accel && r.speed < r.maxSpeed) {                                  // a rocket motor: speeds up in flight
    r.speed = Math.min(r.maxSpeed, r.speed + r.accel * dt / 1000);
    moved = true;
  }
  if (r.homing && !out) {                                                 // slight tracking: turns towards your car, at most `homing` rad/s
    const tx = p.x - r.x, tz = p.z - r.z, d = Math.hypot(tx, tz);
    const h = Math.hypot(r.dir.x, r.dir.z);
    if (d > (r.homingMin ?? 0) && tx * r.dir.x + tz * r.dir.z > 0) {      // (not once it is close, nor after it has gone past)
      const want = Math.atan2(-tx, -tz);
      let err = want - r.yaw;
      err = ((err + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
      const step = Math.max(-r.homing * dt / 1000, Math.min(r.homing * dt / 1000, err));
      if (step) {
        r.yaw += step;
        r.dir.x = -Math.sin(r.yaw) * h; r.dir.z = -Math.cos(r.yaw) * h;
        setProp(ctx, r.n, "rotationY", r.yaw * rad2deg);
        moved = true;
      }
    }
  }
  if (moved) for (const n of [r.n, ...r.flames]) ctx.game.setMeshVelocity(1, n, r.dir.x * r.speed, r.dir.z * r.speed);
  r.x = bridge.num(`${PHYS}::props.${r.n}.x`, r.x);
  r.z = bridge.num(`${PHYS}::props.${r.n}.z`, r.z);
  const travelled = Math.hypot(r.x - r.x0, r.z - r.z0);
  r.y = r.profile ? r.profile(travelled, r.x, r.z) : r.y0 + r.slope * travelled;
  setProp(ctx, r.n, "y", r.y);
  dress?.(r, dt);

  // the vehicles, from the rocket's side: along / sideways in each one's frame, along the path the rocket took since the last frame
  // (the vehicles move too: each is followed from where it was last frame)
  const hl = Math.hypot(p.hx, p.hz) || 1, ax = p.hx / hl, az = p.hz / hl;
  const carY = heightAt(ctx, p.x, p.z) + CAR_H / 2;
  const prev = r.prev;
  const targets = ctx.engine.targets.all().filter((t) => t.owner !== r.owner);
  const tprev = r.tprev || new Map();
  const len = Math.hypot(r.x - prev.x, r.z - prev.z);
  const steps = Math.max(1, Math.ceil(len / 30));
  const gone = carWrecked(ctx);            // your car is already blown up (by another activation): a rocket flies through the wreck
  let hit = null, hx = r.x, hz = r.z, hy = r.y;
  for (let i = 1; i <= steps && !hit; i++) {
    const k = i / steps;
    const rx = prev.x + (r.x - prev.x) * k, rz = prev.z + (r.z - prev.z) * k, ry = prev.y + (r.y - prev.y) * k;
    const cx = prev.cx + (p.x - prev.cx) * k, cz = prev.cz + (p.z - prev.cz) * k;
    const along = (rx - cx) * ax + (rz - cz) * az, lat = -(rx - cx) * az + (rz - cz) * ax;
    if (!gone && Math.abs(along) < CAR_HALF_LEN + HIT_PAD && Math.abs(lat) < CAR_HALF_WID + HIT_PAD && Math.abs(ry - carY) < HIT_H) {
      hit = "player"; hx = rx; hz = rz; hy = ry;
      continue;
    }
    for (const t of targets) {
      const q = tprev.get(t.key) || t;
      const tx = q.x + (t.x - q.x) * k, tz = q.z + (t.z - q.z) * k;
      const th = Math.hypot(t.hx, t.hz) || 1, tax = t.hx / th, taz = t.hz / th;
      const ta = (rx - tx) * tax + (rz - tz) * taz, tl = -(rx - tx) * taz + (rz - tz) * tax;
      if (Math.abs(ta) < t.halfLen + HIT_PAD && Math.abs(tl) < t.halfWid + HIT_PAD && Math.abs(ry - (heightAt(ctx, tx, tz) + TARGET_H)) < HIT_H) {
        hit = t; hx = rx; hz = rz; hy = ry;
        break;
      }
    }
  }
  r.prev = { x: r.x, z: r.z, y: r.y, cx: p.x, cz: p.z };
  r.tprev = new Map(targets.map((t) => [t.key, { x: t.x, z: t.z }]));
  if (hit) return explode(ctx, hx, hy, hz, p, out, hit, hitOpts);
  if (r.blocked?.(prev.x, prev.y, prev.z, r.x, r.y, r.z)) return explode(ctx, r.x, r.y, r.z, p, out, null, hitOpts);
  const ground = heightAt(ctx, r.x, r.z);
  if (r.y < ground + GROUND_PAD) return explode(ctx, r.x, ground + GROUND_PAD, r.z, p, out, null, hitOpts);
  if (travelled > r.range || r.t > (r.maxS ?? FLIGHT_MAX_S)) return explode(ctx, r.x, r.y, r.z, p, out, null, hitOpts);
  return null;
}

/** Stops the rocket's mesh (the effect is ending): it stays where it is. */
export function haltRocket(ctx) {
  const r = ctx.state.rocket;
  if (r) for (const n of [r.n, ...r.flames]) ctx.game.setMeshVelocity(1, n, 0, 0);
}

/**
 * The rocket explodes at (x, y, z). `what`: "player" = it hit your car, a registered vehicle (targets.js) = it hit that one, null = it
 * hit the ground or ran out of range. Sound, fireball (bigger for a car), smoke; your car blown up (blowUpCar: one violation,
 * `opts.kind` / `opts.text`) or shoved by a near miss; a vehicle's hit() is called. Fires `opts.event` ({ phase: result, distance,
 * owner? }). Returns the result: "hit" (your car) | "destroyed" (another vehicle) | "near" | "miss".
 */
export function explode(ctx, x, y, z, p, out, what, opts) {
  const { game, state } = ctx;
  const r = state.rocket;
  const target = what && what !== "player" ? what : null;
  const direct = what === "player";
  state.rocket = null;
  game.setMeshVelocity(1, r.n, 0, 0);
  setProp(ctx, r.n, "visible", false);
  for (const n of r.flames) { game.setMeshVelocity(1, n, 0, 0); setProp(ctx, n, "visible", false); }
  const big = direct || target ? CAR_BLAST : 1;                      // a car blowing up is a bigger fireball
  state.explo = { t: 0, x, y, z, k: big };
  for (const n of [state.fx.core, state.fx.shell]) { setProp(ctx, n, "x", x); setProp(ctx, n, "y", y); setProp(ctx, n, "z", z); }
  for (let i = 0; i < (big > 1 ? 10 : 6); i++) emitPuff(ctx, x + rand(-90, 90) * big, y + rand(0, 60) * big, z + rand(-90, 90) * big, rand(120, 190) * big, rand(1300, 1900) * big, rand(60, 140), 1.2);
  const d = Math.hypot(x - p.x, z - p.z);
  sounds.play("rpg_explosion", { gain: clamp(1.15 - d / 6500, 0.3, 1.15) });
  let result = target ? "destroyed" : "miss";
  if (!out && d < BLAST_R) {
    const hl = Math.hypot(p.hx, p.hz) || 1;
    const lat = -(x - p.x) * (p.hz / hl) + (z - p.z) * (p.hx / hl);       // + = the explosion is on the car's left (as in worldAt)
    const side = lat >= 0 ? 1 : -1;                                       // + = shove the car to the right
    if (direct) {
      // your car blows up: it is gone for a moment (wreckStep), and that is one violation
      result = "hit";
      ctx.engine.violations.report(opts.kind, opts.text);
      blowUpCar(ctx, p);
    } else {
      if (!target) result = "near";
      game.kickPlayer(side * NEAR_LAT, side * NEAR_SPIN, 0);   // a near miss shoves it
    }
  }
  ctx.log?.("rocket: " + result + (target ? " (" + target.owner + ")" : ""));
  ctx.engine.dispatchEvent(new CustomEvent(opts.event, { detail: { phase: result, distance: Math.round(d), ...(target ? { owner: target.owner } : {}) } }));
  target?.hit();                                                          // after the event: the effect that owns the vehicle removes it / ends
  return result;
}

export function stepExplosion(ctx, dt) {
  const e = ctx.state.explo;
  if (!e) return;
  e.t += dt / 1000;
  const fx = ctx.state.fx;
  const radius = (grow, peak, shrinkEnd, start) => (e.t < grow ? start + (peak - start) * e.t / grow : peak * Math.max(0, 1 - (e.t - grow) / shrinkEnd)) * (e.k || 1);
  const rc = radius(0.12, 130, 0.3, 40), rs = radius(0.2, 180, 0.4, 60);
  for (const [n, r] of [[fx.core, rc], [fx.shell, rs]]) {
    if (r > 1) { setProp(ctx, n, "scale", r); setProp(ctx, n, "visible", true); } else setProp(ctx, n, "visible", false);
  }
  if (rc <= 1 && rs <= 1) ctx.state.explo = null;
}

/** A fireball like a rocket's at (x, y, z) (bigger by `k`), for something else blowing up. */
export function fireball(ctx, x, y, z, k = 1) {
  const fx = ctx.state.fx;
  ctx.state.explo = { t: 0, x, y, z, k };
  for (const n of [fx.core, fx.shell]) { setProp(ctx, n, "x", x); setProp(ctx, n, "y", y); setProp(ctx, n, "z", z); }
  for (let i = 0; i < 8; i++) emitPuff(ctx, x + rand(-90, 90) * k, y + rand(0, 60) * k, z + rand(-90, 90) * k, rand(120, 190) * k, rand(1300, 1900) * k, rand(60, 140), 1.2);
}

// -- your car, blown up -------------------------------------------------------------------------------------------------------------
/**
 * Is your car blown up right now (by any running effect)? Several activations of Griefer trollface, Ambush and Trollface, Mine can
 * run at once; while one has the car wrecked the others' rockets and mines pass through it, so it is not blown up (and put back) twice.
 */
export function carWrecked(ctx) {
  return ctx.engine.active.some((a) => a.ctx.state.wreck);
}

/** Your car is hit: fireball, the wheels fly off, the body is gone and the car is stopped; wreckStep() puts it back on the track. */
export function blowUpCar(ctx, p) {
  const { state } = ctx;
  state.wreck = { ms: 0, crash: state.crash || (state.crash = new WheelCrash(ctx, { hide() {}, keep() {}, show() {} })) };
  state.wreck.crash.scatter();
  ctx.game.setCarVisible(false);
  for (let i = 0; i < 6; i++) emitPuff(ctx, p.x + rand(-60, 60), 40 + (state.gy || 0) + rand(0, 80), p.z + rand(-60, 60), rand(150, 230), rand(1800, 2600), rand(80, 160), 1.3);
}

/** The wreck: the car stays gone and halted for WRECK_MS, then is put back on the track. Returns true while it lasts. */
export function wreckStep(ctx, dt, p, out) {
  const { game, state } = ctx;
  const w = state.wreck;
  if (!w) return false;
  w.ms += dt;
  game.setCarVisible(false);
  const k = w.ms > 600 ? 0 : Math.exp(-Math.min(dt, 100) / 1000 / WRECK_HALT_TAU_S);
  if (!out) game.setPlayerVelocity(p.vx * k, p.vz * k);
  if (w.ms >= WRECK_MS) endWreck(ctx);
  return true;
}

export function endWreck(ctx) {
  const { game, state } = ctx;
  if (!state.wreck) return;
  state.wreck = null;
  game.setCarVisible(true);
  game.returnToTrack();
}
