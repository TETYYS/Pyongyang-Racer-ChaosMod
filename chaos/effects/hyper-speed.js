// Hyper Speed - the player car's top speed is SPEED_MULTIPLIER times its normal value.
//
// The game clamps the car's speed to RCar.m_MaxVel (+ accel pad / booster
// bonus), so raising m_MaxVel lifts the cap. The chaos physics layer
// (chaosPhys.baseMaxVel, see tools/carphysics.py) keeps its own copy of the top
// speed to work out how much grip the tyres have. We raise that copy only to
// GRIP_MULTIPLIER (1 = grip stays at the normal car's), so a car going faster
// than its normal top speed exceeds the grip limit and slides / tips in turns.
// Turning stays the same, so the car just covers more ground per turn.
//
// m_MaxVel is only a cap. The speed the car can really reach is set by its
// acceleration against rolling friction (m_Accel 20 vs m_RollFric 0.05 gives
// about 380-400, only ~1.3x the normal 300), so with the cap alone the car
// never got near the new top speed, and so never exceeded the grip limit and
// never slid or tipped. Acceleration itself stays the same; instead the rolling
// drag is divided by SPEED_MULTIPLIER, which lifts that equilibrium so the car can
// reach the cap (it just keeps accelerating for longer). The game rewrites
// m_RollFric from the terrain on every tick, so this goes through the physics
// layer's `rollFricScale`, which is applied right before the speed update.
// Above the normal top speed the car's own grip limit (see tools/carphysics.py)
// makes hard turns slide, and tip it over when violent.
//
// Engine sound and backfires: the first time the car is accelerating while already above its normal top speed
// (assets/accel.wav plays once per activation), and every backfire pop in that clip (BACKFIRES: onset times found in the
// file, from 4.62 s on) shows a flame at the exhaust for one frame of the game (the stage runs at 20 fps, so 50 ms).
// The flame is a game prop that moves with the car (CarPhysics.setVel), so it stays on the pipe while the car speeds along.
//
// The car is checked every frame. A new race creates a new car object with the
// normal values again, so the boost is re-applied to it. stop() puts the normal
// values back on the car that is still active.

import { sounds } from "../sound.js";

const SPEED_MULTIPLIER = 3;
const GRIP_MULTIPLIER = 1;

const PHYS = "chaosmod.CarPhysics";
const SOUND = "accel";
const SOUND_GAIN = 0.9;
const OVER_SPEED = 1.02;           // "above the normal top speed": speed > normal m_MaxVel * this (per game tick, like m_MaxVel)

// Backfire pops in accel.wav: [seconds from the start of the clip, loudness of the transient (high-pass RMS)].
// Found by onset detection on the file (a burst that jumps well above the 30 ms before it); each was checked against the waveform.
const BACKFIRES = [
  [4.627, 0.286], [4.997, 0.112], [5.464, 0.224], [5.745, 0.199], [6.166, 0.279], [6.405, 0.168], [6.549, 0.090],
  [6.884, 0.215], [7.271, 0.230], [7.517, 0.146], [7.722, 0.113], [7.996, 0.194], [8.231, 0.199], [8.469, 0.185],
  [8.674, 0.142], [8.826, 0.101], [8.958, 0.149], [9.127, 0.106], [9.247, 0.066], [9.397, 0.102], [9.556, 0.106],
  [9.718, 0.066], [9.790, 0.089], [9.892, 0.154], [10.017, 0.116], [10.199, 0.067], [10.358, 0.120], [10.502, 0.133],
];
const LOUD_REF = 0.28;             // transient loudness that gives a full-size flame
const FLAME_MS = 50;               // one frame of the game's 20 fps stage
const LATE_MS = 120;               // a backfire later than this when its turn comes (the page stalled) is skipped, not shown late

// The exhaust, in the car's own frame, in game units: behind the middle of the car, sideways (+ = the player's left) and up from the ground.
// The stock car is 348 long (rear panel 174 behind its middle, tail pipe height 24-43). The bus (double-decker-bus.js) ends 140 behind it.
// The Chinese import has no exhaust, so it does not backfire.
export const EXHAUST = { car: { back: 182, lat: 30, up: 30 }, bus: { back: 148, lat: 40, up: 34 } };
export const FLAME_PAL = [0xfff1a8, 0xffa51f, 0xff5a0f];   // pipe end, middle, tip (also used by NOS Nitro's flame)

/**
 * One flame tongue from the origin along `dir` (unit), as rings that narrow to a point, coloured in bands along its length: hot
 * yellow at the pipe through orange to red at the tip (palette indexes 0, 1, 2). One surface rather than nested cones, because the
 * renderer sorts triangles painter-style and an inner cone would just be hidden by the outer one.
 */
export function tongue(verts, tris, dir, r, len, sides = 6) {
  const up = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = [dir[1] * up[2] - dir[2] * up[1], dir[2] * up[0] - dir[0] * up[2], dir[0] * up[1] - dir[1] * up[0]];
  const ul = Math.hypot(...u); u[0] /= ul; u[1] /= ul; u[2] /= ul;
  const w = [dir[1] * u[2] - dir[2] * u[1], dir[2] * u[0] - dir[0] * u[2], dir[0] * u[1] - dir[1] * u[0]];
  const T = [0, 0.3, 0.65], K = [1, 0.8, 0.45];            // ring distance (fraction of len) and radius (fraction of r)
  const first = verts.length / 3;
  for (let j = 0; j < T.length; j++) {
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * 2 * Math.PI, c = Math.cos(a) * r * K[j], d = Math.sin(a) * r * K[j];
      verts.push(dir[0] * len * T[j] + u[0] * c + w[0] * d, dir[1] * len * T[j] + u[1] * c + w[1] * d, dir[2] * len * T[j] + u[2] * c + w[2] * d);
    }
  }
  verts.push(dir[0] * len, dir[1] * len, dir[2] * len);
  const tip = first + T.length * sides;
  for (let j = 0; j < T.length; j++) {
    for (let i = 0; i < sides; i++) {
      const a0 = first + j * sides + i, a1 = first + j * sides + (i + 1) % sides;
      if (j + 1 < T.length) {
        const b0 = a0 + sides, b1 = a1 + sides;
        tris.push(a0, a1, b1, j, a0, b1, b0, j);
      } else {
        tris.push(a0, a1, tip, j);
      }
    }
  }
}

/** The backfire flame: a ragged tongue (a long one with two short ones splayed beside it) trailing along +z from its origin. */
function backfireMesh() {
  const verts = [], tris = [];
  const splay = (deg) => [Math.sin(deg * Math.PI / 180), 0, Math.cos(deg * Math.PI / 180)];
  tongue(verts, tris, [0, 0, 1], 11, 105);
  tongue(verts, tris, splay(30), 7, 62);
  tongue(verts, tris, splay(-36), 6, 52);
  return { verts, tris };
}

const setProp = (ctx, n, prop, v) => ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v);

/** Player's pose from the wheels, which the game keeps in step with the car: middle, heading (unit) and the way to its left. */
export function carFrame(ctx) {
  const { bridge, game } = ctx;
  const w = (name) => [bridge.num(game.player(`m_${name}WheelLoc.x`)), bridge.num(game.player(`m_${name}WheelLoc.z`))];
  const fl = w("FL"), fr = w("FR"), bl = w("BL"), br = w("BR");
  let fx = (fl[0] + fr[0] - bl[0] - br[0]) / 2, fz = (fl[1] + fr[1] - bl[1] - br[1]) / 2;
  const l = Math.hypot(fx, fz);
  if (!(l > 1)) return null;
  fx /= l; fz /= l;
  return {
    x: bridge.num(game.player("currState.loc.x"), 0),
    y: bridge.num(game.player("currState.loc.y"), 0),
    z: bridge.num(game.player("currState.loc.z"), 0),
    fx, fz, lx: -fz, lz: fx,
    vx: bridge.num(game.player("currState.vel.x"), 0) * 12,
    vz: bridge.num(game.player("currState.vel.z"), 0) * 12,
  };
}

export function exhaustSpec(ctx) {
  const { bridge, game, engine } = ctx;
  if (bridge.get(game.player("chaosPhys.bodyOn")) !== true) return EXHAUST.car;      // the stock car
  const ids = engine?.active?.map((a) => a.effect.id) ?? [];
  if (ids.includes("double_decker_bus")) return EXHAUST.bus;
  return null;                                                                       // some other body (Chinese import): no exhaust
}

function hideFlame(ctx) {
  const { state, game } = ctx;
  if (state.flameOn) {
    game.setMeshVelocity(1, state.flame, 0, 0);
    setProp(ctx, state.flame, "visible", false);
    state.flameOn = false;
  }
}

/** Shows one backfire flame at the exhaust, trailing back along the car, for one frame. */
function backfire(ctx, loud) {
  const { state, game, bridge } = ctx;
  if (state.flame == null || state.flame < 0) return;
  if (bridge.get(game.player("isCarOut")) === true) return;
  const spec = exhaustSpec(ctx);
  const f = spec && carFrame(ctx);
  if (!f) return;
  const x = f.x - f.fx * spec.back + f.lx * spec.lat;
  const z = f.z - f.fz * spec.back + f.lz * spec.lat;
  const n = state.flame;
  setProp(ctx, n, "x", x); setProp(ctx, n, "y", f.y + spec.up); setProp(ctx, n, "z", z);
  setProp(ctx, n, "rotationY", Math.atan2(-f.fx, -f.fz) * 180 / Math.PI + (Math.random() - 0.5) * 12);   // trails behind the heading
  setProp(ctx, n, "rotationX", -5 - Math.random() * 10);                         // a little upward (rotationZ is not used: it does not roll the mesh about its own axis once it is yawed)
  setProp(ctx, n, "scale", 1 + 0.6 * loud + Math.random() * 0.2);
  setProp(ctx, n, "visible", true);
  game.setMeshVelocity(1, n, f.vx, f.vz);                                    // moves with the car
  state.flameOn = true;
  state.flameUntil = performance.now() + FLAME_MS;
}

/** Starts the sound the first time the car accelerates above its normal top speed. */
function checkTrigger(ctx) {
  const { game, state } = ctx;
  if (state.soundStarted || state.base == null) return;
  if ((game.getKeyMask() & 3) !== 1) return;                                 // throttle (up) held, not braking
  if (game.playerSpeed() / 12 <= state.base * OVER_SPEED) return;
  state.soundStarted = true;
  state.sound = sounds.play(SOUND, {
    gain: SOUND_GAIN,
    onStart: (heardAt) => { state.heardAt = heardAt; },
  });
}

/** Shows the flames that are due and hides the one whose frame is over. */
function stepBackfires(ctx) {
  const { state } = ctx;
  const now = performance.now();
  if (state.flameOn && now >= state.flameUntil) hideFlame(ctx);
  if (state.heardAt == null) return;
  const t = now - state.heardAt;
  let due = null;
  while (state.next < BACKFIRES.length && t >= BACKFIRES[state.next][0] * 1000) {
    const [at, peak] = BACKFIRES[state.next++];
    if (t - at * 1000 <= LATE_MS) due = peak;                               // several due at once: show the last
  }
  if (due != null) backfire(ctx, Math.max(0.4, Math.min(1, due / LOUD_REF)));
}

/** Honk Boosting's state while it is active and has boosted the car (horn held, or easing back down), else null. */
function honkBoost(ctx) {
  return ctx.engine?.active?.find((a) => a.effect.id === "honk_boost")?.ctx?.state ?? null;
}

// Writes the boosted top speed to the current car if it still has the normal one.
function apply(ctx) {
  const { bridge, game, state } = ctx;
  const cur = bridge.num(game.player("m_MaxVel"));
  if (cur == null || cur <= 0 || cur === state.boosted) return;

  const honk = honkBoost(ctx);                                // a honk-boosted cap is not the car's normal one
  state.base = honk?.written != null && honk.written === cur && honk.base > 0 ? honk.base : cur;
  state.boosted = state.base * SPEED_MULTIPLIER;
  state.boostedGrip = state.base * GRIP_MULTIPLIER;
  bridge.set(game.player("m_MaxVel"), state.boosted);
  // Physics copy of the top speed. Created lazily on the car's first physics tick;
  // if it does not exist yet it is copied from m_MaxVel, which is already boosted
  // (so grip is then at the full speed multiplier for that car).
  if (bridge.get(game.player("chaosPhys")) != null) {
    bridge.set(game.player("chaosPhys.baseMaxVel"), state.boostedGrip);
  }
}

export default {
  id: "hyper_speed",
  name: "Hyper Speed",
  duration: 15,

  start(ctx) {
    ctx.state.boosted = null;
    ctx.state.base = null;
    Object.assign(ctx.state, { soundStarted: false, sound: null, heardAt: null, next: 0, flame: null, flameOn: false, flameUntil: 0 });
    sounds.load(SOUND);                                       // fetch and decode now so the clip starts without delay
    const m = backfireMesh();
    const n = ctx.game.spawnProp(m.verts, m.tris, FLAME_PAL, 0);   // sits at the exhaust: stays under the car body
    ctx.state.flame = n;
    if (n >= 0) setProp(ctx, n, "visible", false);
    const prev = ctx.game.getPhysics("rollFricScale");
    const honk = honkBoost(ctx);                              // the horn held right now: its drag cut is not the normal drag
    ctx.state.prevFricScale = honk?.fricWritten != null && honk.fricWritten === prev ? honk.fricPrev : typeof prev === "number" ? prev : 1;
    ctx.game.setPhysics("rollFricScale", 1 / SPEED_MULTIPLIER);
    apply(ctx);
  },

  tick(ctx) {
    apply(ctx);
    checkTrigger(ctx);
    stepBackfires(ctx);
  },

  stop(ctx) {
    const { bridge, game, state } = ctx;
    state.sound?.stop();
    if (state.flame != null && state.flame >= 0) { hideFlame(ctx); game.dropProp(state.flame); }
    state.flame = null;
    game.setPhysics("rollFricScale", state.prevFricScale ?? 1);
    if (state.base == null) return;
    // Only restore the car if it still has the boosted value. If a new race has
    // started, its car already has the normal values.
    const cur = bridge.num(game.player("m_MaxVel"));
    if (cur !== state.boosted) return;
    bridge.set(game.player("m_MaxVel"), state.base);
    if (bridge.get(game.player("chaosPhys")) != null) {
      bridge.set(game.player("chaosPhys.baseMaxVel"), state.base);
    }
  },
};
