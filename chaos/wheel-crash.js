// The wheel-pop crash shared by Pot Holes and Chinese import (fuel barrels).
//
// trigger(): one random wheel comes off the car and is thrown away as a loose wheel prop (bounces down the road);
// the car then grinds to a halt, and RESPAWN_DELAY_MS later the wheel is back and the car is put on the track with the
// game's own ReturnToTrack(). tick() runs the halt / respawn and moves the loose wheels; it returns true while the car
// is crashed (the caller should do nothing else with the car then).
//
// How a wheel is hidden / shown is up to the caller (`hooks`), because a custom body may not have the game's own wheels:
//   hide(i)  once, when the wheel comes off       (default: the game's wheel mesh .visible = false)
//   keep(i)  every tick while it is off           (default: hide again, the game's LOD code shows them now and then)
//   show(i)  when the car is repaired
// `onRepair` runs just after the car has been put back.

import { playerPose } from "./track.js";
import { sounds } from "./sound.js";

const PHYS = "chaosmod.CarPhysics";
export const WHEEL_NAMES = ["front left", "front right", "back left", "back right"];
const WHEEL_R = 46, WHEEL_W = 40;           // the loose wheel
const WHEEL_AXLE = 100, WHEEL_TRACK = 65;   // where the wheels sit on the car (from its centre)
const WHEEL_KICK = 650, WHEEL_POP = 1300;   // sideways and upward launch speed, units/s
const GRAVITY = 3200, WHEEL_LIFE_MS = 4000;
const WHEEL_PALETTE = [0x151515, 0x8a8a8f]; // tyre, hub
const HALT_TAU_S = 0.18;                    // after a hit the car's speed dies away with this time constant
export const RESPAWN_DELAY_MS = 1200;       // from losing the wheel to being put back on the track
export const SAFE_AFTER_RESPAWN_MS = 1500;

/** A wheel lying with its axle along x: tyre and hub as flat triangles. Returns { verts, tris }. */
function buildWheel() {
  const N = 12, verts = [], tris = [];
  const ring = (x, r) => {
    const first = verts.length / 3;
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2;
      verts.push(x, Math.cos(a) * r, Math.sin(a) * r);
    }
    return first;
  };
  const l = ring(-WHEEL_W / 2, WHEEL_R), r = ring(WHEEL_W / 2, WHEEL_R);
  const hubL = ring(-WHEEL_W / 2 - 1, WHEEL_R * 0.55), hubR = ring(WHEEL_W / 2 + 1, WHEEL_R * 0.55);
  const cl = verts.length / 3; verts.push(-WHEEL_W / 2 - 1, 0, 0);
  const cr = verts.length / 3; verts.push(WHEEL_W / 2 + 1, 0, 0);
  for (let i = 0; i < N; i++) {
    const j = (i + 1) % N;
    tris.push(l + i, l + j, r + j, 0, l + i, r + j, r + i, 0);   // tread
    tris.push(cl, hubL + i, hubL + j, 1, cr, hubR + i, hubR + j, 1);   // hubs
    tris.push(l + i, l + j, hubL + j, 0, l + i, hubL + j, hubL + i, 0);   // side walls
    tris.push(r + i, r + j, hubR + j, 0, r + i, hubR + j, hubR + i, 0);
  }
  return { verts, tris };
}

export class WheelCrash {
  constructor(ctx, hooks = {}, onRepair = null) {
    this.ctx = ctx;
    this.onRepair = onRepair;
    const { game } = ctx;
    this.hooks = {
      hide: (i) => game.setWheelVisible(i, false),
      keep: (i) => game.setWheelVisible(i, false),
      show: (i) => game.setWheelVisible(i, true),
      ...hooks,
    };
    this.broken = null;      // { wheel, ms } while crashed
    this.flyers = [];
    this.safeMs = 0;         // set after a respawn
    this.wheelModel = null;
  }

  get crashed() { return this.broken != null; }

  /** The car loses a random wheel. Returns its number (0 FL, 1 FR, 2 BL, 3 BR). */
  trigger() {
    const wheel = Math.floor(Math.random() * 4);
    this.hooks.hide(wheel);
    this.broken = { wheel, ms: 0 };
    this._launchWheel(wheel, playerPose(this.ctx));
    sounds.play("tire");
    this.ctx.engine?.violations.report("wheel", "You shouldn't be allowed on the road!");   // a broken car is a violation too
    return wheel;
  }

  /** Per frame (call only while racing). True while the car is crashed. */
  tick(dtMs) {
    const { game } = this.ctx;
    const p = playerPose(this.ctx);
    this._moveFlyers(dtMs);
    if (this.broken) {
      this.broken.ms += dtMs;
      this.hooks.keep(this.broken.wheel);
      // the car grinds to a halt (and stays there, whatever the throttle does, until it is put back)
      const k = this.broken.ms > 600 ? 0 : Math.exp(-Math.min(dtMs, 100) / 1000 / HALT_TAU_S);
      game.setPlayerVelocity(p.vx * k, p.vz * k);
      if (this.broken.ms >= RESPAWN_DELAY_MS) this.repair();
      return true;
    }
    this.safeMs = Math.max(0, this.safeMs - dtMs);
    return false;
  }

  /** The whole car blows apart (Griefer trollface): all four wheels are thrown off. tick() moves and removes them; there is nothing to repair. */
  scatter(power = 1.6) {
    const p = playerPose(this.ctx);
    for (let w = 0; w < 4; w++) this._launchWheel(w, p, power);
    sounds.play("tire");
  }

  /** Wheel back on, car back on the track. */
  repair() {
    const { bridge, game } = this.ctx;
    if (!this.broken) return;
    this.hooks.show(this.broken.wheel);
    this.broken = null;
    this.safeMs = SAFE_AFTER_RESPAWN_MS;
    game.returnToTrack();
    this.onRepair?.();
  }

  /** The effect ended: finish a respawn in progress and remove the loose wheels. */
  finish() {
    this.repair();
    for (const w of this.flyers) this.ctx.game.dropProp(w.n);
    this.flyers = [];
  }

  _launchWheel(wheel, p, power = 1) {
    const { bridge, game } = this.ctx;
    const model = this.wheelModel || (this.wheelModel = buildWheel());
    const n = game.spawnProp(model.verts, model.tris, WHEEL_PALETTE);
    if (n < 0) return;
    const side = wheel % 2 === 1 ? 1 : -1;          // + = the car's right
    const rx = p.hz, rz = -p.hx;                    // unit vector to the car's right
    const along = wheel < 2 ? WHEEL_AXLE : -WHEEL_AXLE;
    const x = p.x + p.hx * along + rx * side * WHEEL_TRACK;
    const z = p.z + p.hz * along + rz * side * WHEEL_TRACK;
    const gy = bridge.call(game.client("m_Terrain.GetHeightInfo"), [p.x, p.z]);
    this.flyers.push({
      n, x, z, y: (typeof gy === "number" ? gy : 0) + WHEEL_R,
      vx: p.vx * 12 + rx * side * WHEEL_KICK * power * (power > 1 ? 0.6 + Math.random() : 1) + (power > 1 ? (Math.random() - 0.5) * 900 : 0) * p.hx,
      vz: p.vz * 12 + rz * side * WHEEL_KICK * power * (power > 1 ? 0.6 + Math.random() : 1) + (power > 1 ? (Math.random() - 0.5) * 900 : 0) * p.hz,
      vy: WHEEL_POP * power * (power > 1 ? 0.7 + Math.random() * 0.6 : 1),
      roll: 0, heading: Math.atan2(-p.hx, -p.hz) * 180 / Math.PI, age: 0,
    });
  }

  _moveFlyers(dtMs) {
    const { bridge, game } = this.ctx;
    const dt = Math.min(dtMs, 100) / 1000;
    this.flyers = this.flyers.filter((w) => {
      w.age += dtMs;
      if (w.age > WHEEL_LIFE_MS) { game.dropProp(w.n); return false; }
      w.vy -= GRAVITY * dt;
      w.x += w.vx * dt; w.y += w.vy * dt; w.z += w.vz * dt;
      const gy = bridge.call(game.client("m_Terrain.GetHeightInfo"), [w.x, w.z]);
      const floor = (typeof gy === "number" ? gy : 0) + WHEEL_R;
      if (w.y < floor) {
        w.y = floor;
        w.vy = w.vy < -400 ? -w.vy * 0.45 : 0;
        w.vx *= 0.8; w.vz *= 0.8;
      }
      w.roll += Math.hypot(w.vx, w.vz) / WHEEL_R * dt * 57.3;
      const m = `${PHYS}::props.${w.n}`;
      bridge.set(`${m}.x`, w.x); bridge.set(`${m}.y`, w.y); bridge.set(`${m}.z`, w.z);
      bridge.set(`${m}.rotationY`, w.heading);
      bridge.set(`${m}.rotationX`, w.roll);
      return true;
    });
  }
}
