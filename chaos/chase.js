// Helpers for effects where a car chases the player (Traffic stop, Road Rage, Police Chase): steering a car along the
// track's waypoint path in a lane, turning it towards a point, and putting one on the road behind the player.
// Cars are { x, z, hx, hz (heading), speed, dir, t (next waypoint), lane, sx, sz, tx, tz (see retarget) }.

import { nextIdx, locate, walkAhead } from "./track.js";

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const approach = (v, target, step) => (v < target ? Math.min(target, v + step) : Math.max(target, v - step));

/** Aim point for a car heading for waypoint `car.t`: that waypoint shifted sideways into its lane (as heavy-traffic.js). */
export function retarget(path, car) {
  const prev = nextIdx(path, car.t, -car.dir);
  let sx = path[car.t][0] - path[prev][0], sz = path[car.t][1] - path[prev][1];
  const l = Math.hypot(sx, sz) || 1;
  sx /= l; sz /= l;
  car.sx = sx; car.sz = sz;
  car.tx = path[car.t][0] - sz * car.lane;
  car.tz = path[car.t][1] + sx * car.lane;
}

/** Sideways offset of a spot from the path (+ = the player's left) next to waypoint loc.t. */
export function laneOffset(path, p, loc) {
  const prev = nextIdx(path, loc.t, -loc.dir);
  let sx = path[loc.t][0] - path[prev][0], sz = path[loc.t][1] - path[prev][1];
  const l = Math.hypot(sx, sz) || 1;
  sx /= l; sz /= l;
  return -(p.x - path[prev][0]) * sz + (p.z - path[prev][1]) * sx;
}

export function turnToward(car, tx, tz, rate, dt) {
  let diff = Math.atan2(tz - car.z, tx - car.x) - Math.atan2(car.hz, car.hx);
  while (diff > Math.PI) diff -= 2 * Math.PI;
  while (diff < -Math.PI) diff += 2 * Math.PI;
  const ha = Math.atan2(car.hz, car.hx) + clamp(diff, -rate * dt, rate * dt);
  car.hx = Math.cos(ha); car.hz = Math.sin(ha);
}

/** Follow the waypoint path in `car.lane` (steering only: the game moves the car, see CarPhysics.setVel). */
export function drivePath(path, car, rate, dt) {
  for (let k = 0; k < 3; k++) {
    const remaining = (car.tx - car.x) * car.sx + (car.tz - car.z) * car.sz;
    if (remaining > 900) break;
    car.t = nextIdx(path, car.t, car.dir);
    retarget(path, car);
  }
  turnToward(car, car.tx, car.tz, rate, dt);
}

/** A car `dist` units behind the player on the path, in `lane`, driving the same way (no speed or mesh); null if no room. */
export function carBehind(path, p, dist, lane) {
  const loc = locate(path, p);
  const behind = { t: nextIdx(path, loc.t, -loc.dir), dir: -loc.dir };      // walk back along the path
  const spot = walkAhead(path, p, behind, dist);
  if (!spot) return null;
  const car = { dir: loc.dir, lane, t: nextIdx(path, spot.t, loc.dir) };
  retarget(path, car);
  car.x = spot.x - car.sz * car.lane;
  car.z = spot.z + car.sx * car.lane;
  car.hx = car.sx; car.hz = car.sz;
  return car;
}

const FOLLOW = { turn: 2.4, kp: 2.5, catchCap: 1500, accel: 5000, brake: 7000 };   // rad/s, 1/s, units/s, units/s^2

/**
 * Keeps a car at `aT` units along the player's heading (negative = behind) and `lT` to the player's left: steers at a point ahead
 * of that spot and sets the speed from the gap error. `p` is the player's pose, `v` its speed along its heading (units/s) and `a`
 * where the car is now (along the heading).
 */
export function follow(car, p, v, a, aT, lT, dt, down = FOLLOW.brake) {
  const ta = Math.max(a, aT - 300) + 1000;
  turnToward(car, p.x + p.hx * ta - p.hz * lT, p.z + p.hz * ta + p.hx * lT, FOLLOW.turn, dt);
  const tv = Math.max(0, v + clamp(FOLLOW.kp * (aT - a), -v, FOLLOW.catchCap));
  car.speed = approach(car.speed, tv, (tv > car.speed ? FOLLOW.accel : down) * dt);
}
