// NOS Nitro - a nitro button appears at the bottom left of the picture. Pressing Space (which is the nitro button's key for as long as
// it is there, not the horn) uses it, once, while you keep driving (nothing is paused, no cutscene):
//
//   1. the camera sequence, a dolly zoom: the lens widens a lot while the camera closes in on the car just enough to keep it (almost) the
//      same size, so the car stays in the middle of the picture and the world around it rushes away and stretches past the edges, as if
//      the car were about to shoot off (the parallax between the car and the scenery comes from the small camera move, the stretch from
//      the lens). It lasts as long as its sound (chaos/assets/nos_middle.wav, a build-up), and speeds up with it,
//   2. then the boost: one strong kick, forward and 15 degrees up, so the car jumps (game.launchCar: tools/carphysics.py `launch`; it
//      flies until it lands), with an explosion sound and a big flame out of the exhaust (the backfire flame of Hyper Speed, much
//      bigger, trailing back and down), while the camera relaxes back to normal.
// If Space is not pressed before the effect's time is up, the button just goes away and nothing happens.
//
// * Space: chaos/horn.js lets an effect claim a fresh Space press (`horn.claim`); a claimed press, its auto-repeats and its release
//   never reach the game, so there is no honk and no honk boost. Only the first press while the car is racing and the game is not
//   paused counts.
// * Dolly zoom: chaosmod.CarPhysics camFov / camDolly (tools/carphysics.py, postCamera; game.setDollyZoom). Lens and camera are set
//   in the same frame, so the car's size doesn't wobble. Camera3D.zoom can't be used: the game projects through its own fixed matrix
//   (ProjectUV), which camFov scales. Skipped in First Person (the camera is that effect's); the boost still happens, after the same wait.
// * The flame is a game prop (spawnProp) put at the exhaust once the kick has been applied; it moves with the car (setMeshVelocity)
//   and its height follows the car's, every animation frame.
// Needs the SWF patched with launch / camFov / camDolly (python tools/patch.py).

import { sounds } from "../sound.js";
import { horn } from "../horn.js";
import { tongue, carFrame, exhaustSpec, EXHAUST, FLAME_PAL } from "./hyper-speed.js";

const ID = "nos_nitro";
const ASSETS = {
  button: new URL("../assets/nos_button.png", import.meta.url).href,
};
const PHYS = "chaosmod.CarPhysics";

const DURATION_S = 30;               // how long the button stays if Space is not pressed
const BUTTON_LEFT = 5, BUTTON_BOTTOM = 4, BUTTON_SIZE = 12;   // % of the picture's width / height / width (clear of the fullscreen button)
const BOOST = 2;                   // the kick: this many times the car's base top speed, added forward and 15 degrees up (tools/carphysics.py LAUNCH_ANGLE)
const BUILDUP_SOUND = "nos_middle";  // chaos/assets/nos_middle.wav: the dolly zoom's sound; the zoom lasts as long as it
const BOOM_SOUND = "rpg_explosion", BOOM_GAIN = 1.4;   // the boost's bang
const ZOOM_MS = 4350;                // (the build-up's length, until the decoded clip says otherwise)
const ZOOM_POWER = 2;                // the zoom's progress = time ^ this: it speeds up with the sound's build-up
const RELEASE_MS = 1400;             // after the kick the camera relaxes back over this long; the flame burns as long
const FOV_PEAK = 0.4;                // the lens at its widest (scale of the picture: 0.4 = the distance looks 2.5x as far)
const CAR_PEAK = 0.85;               // the size of the car's rear on screen then (1 = it doesn't change at all)
const CAR_REAR = 110;                // the car's rear, in front of its middle: what keeps its size (near things grow fastest as the camera closes in)
const MIN_REAR_DIST = 60;
const KICK_WAIT_MS = 400;            // the kick is applied in the game's next tick (83 ms); the flame starts then, or after this at the latest
const FLAME_SCALE = 4;               // the flame's size, in backfire flames (the stock car is 348 long: this one is 420)
const FLAME_PITCH = 15;              // degrees it points down from trailing straight back (the car is going up)


// -- page elements -------------------------------------------------------------------------------------------------------------------
const STYLE = `
@keyframes nos-pulse { 0%, 100% { transform: scale(1); filter: drop-shadow(0 0 5px rgba(255,40,40,.5)); }
                       50% { transform: scale(1.07); filter: drop-shadow(0 0 15px rgba(255,70,70,.95)); } }
@keyframes nos-press { to { transform: scale(.8); opacity: 0; } }`;

function stageEl() {
  return document.getElementById("stage") || document.body;
}

function makeButton(stage) {
  const img = new Image();
  img.src = ASSETS.button;
  img.alt = "NOS (Space)";
  img.draggable = false;
  Object.assign(img.style, {
    position: stage === document.body ? "fixed" : "absolute", left: `${BUTTON_LEFT}%`, bottom: `${BUTTON_BOTTOM}%`,
    width: `${BUTTON_SIZE}cqw`, minWidth: "44px", height: "auto", pointerEvents: "none", userSelect: "none",
    zIndex: "5", animation: "nos-pulse 1.1s ease-in-out infinite",
  });
  const hud = document.getElementById("chaos-hud");
  stage.insertBefore(img, hud && hud.parentNode === stage ? hud : null);
  return img;
}

// -- the camera ----------------------------------------------------------------------------------------------------------------------
/** How far (horizontally) the chase camera is from the car's middle now. */
function cameraDistance(ctx) {
  const { bridge, game } = ctx;
  const n = (path) => bridge.num(path, NaN);
  const d = Math.hypot(n(game.client("m_View.camera.x")) - n(game.player("currState.loc.x")),
    n(game.client("m_View.camera.z")) - n(game.player("currState.loc.z")));
  return Number.isFinite(d) && d > 1 ? d : 450;
}

/**
 * The dolly zoom at `e` (0 = normal view, 1 = its widest): the lens widens, and the camera closes in on the car so that the car's rear
 * keeps (almost) its size: something at distance r looks (lens scale / r) big, so the rear's distance goes from r0 to fov * r0 / size.
 */
function dollyZoom(ctx, e) {
  const { state } = ctx;
  const fov = 1 - (1 - FOV_PEAK) * e;
  const size = 1 - (1 - CAR_PEAK) * e;
  const d0 = state.camDist;
  const r0 = Math.max(MIN_REAR_DIST, d0 - CAR_REAR);
  const d = Math.max(MIN_REAR_DIST, fov * r0 / size) + (d0 - r0);
  ctx.game.setDollyZoom(Math.min(0.9, Math.max(0, 1 - d / d0)), fov);
  state.camMoved = true;
}

/** Camera and lens back to normal (safe to call twice). */
function resetCamera(ctx) {
  const { game, state } = ctx;
  if (state.camMoved) game.setDollyZoom(0, 1);
  state.camMoved = false;
}

// -- the flame -----------------------------------------------------------------------------------------------------------------------
/** A big ragged flame: a long tongue with four shorter ones splayed beside it, trailing along +z from its origin (as Hyper Speed's). */
function flameMesh() {
  const verts = [], tris = [];
  const splay = (deg) => [Math.sin(deg * Math.PI / 180), 0, Math.cos(deg * Math.PI / 180)];
  tongue(verts, tris, [0, 0, 1], 11, 105);
  tongue(verts, tris, splay(30), 7, 62);
  tongue(verts, tris, splay(-36), 6, 52);
  tongue(verts, tris, splay(12), 8, 80);
  tongue(verts, tris, splay(-14), 8, 76);
  return { verts, tris };
}

const setProp = (ctx, n, prop, v) => ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v);

function hideFlame(ctx) {
  const { state, game } = ctx;
  if (state.flameOn && state.flame >= 0) {
    game.setMeshVelocity(1, state.flame, 0, 0);
    setProp(ctx, state.flame, "visible", false);
  }
  state.flameOn = false;
}

/** The flame lights at the exhaust, trailing back and down, moving with the car. */
function lightFlame(ctx) {
  const { state, game } = ctx;
  const spec = exhaustSpec(ctx) || EXHAUST.car;      // (a body without an exhaust still gets it: it is the boost's)
  const f = carFrame(ctx);
  if (!f) return;
  const n = state.flame;
  state.flameSpec = spec;
  setProp(ctx, n, "x", f.x - f.fx * spec.back + f.lx * spec.lat);
  setProp(ctx, n, "z", f.z - f.fz * spec.back + f.lz * spec.lat);
  state.flameYaw = Math.atan2(-f.fx, -f.fz) * 180 / Math.PI;
  game.setMeshVelocity(1, n, f.vx, f.vz);            // the game's own tick moves it with the car
  state.flameOn = true;
  flickerFlame(ctx, f, 0);
  setProp(ctx, n, "visible", true);
}

/** One animation frame of the flame: follows the car's height, flickers, shrinks away over its last third. */
function flickerFlame(ctx, f, t) {
  const { state } = ctx;
  const n = state.flame;
  f = f || carFrame(ctx);
  if (!f) return;
  const fade = t < 0.65 ? 1 : Math.max(0, 1 - (t - 0.65) / 0.35);
  setProp(ctx, n, "y", f.y + state.flameSpec.up);
  setProp(ctx, n, "rotationY", state.flameYaw + (Math.random() - 0.5) * 14);
  setProp(ctx, n, "rotationX", FLAME_PITCH + (Math.random() - 0.5) * 12);
  setProp(ctx, n, "scale", Math.max(0.05, FLAME_SCALE * fade * (0.85 + Math.random() * 0.3)));
}

// -- the nitro -----------------------------------------------------------------------------------------------------------------------
/** Space was pressed (called by horn.js on a fresh press): true = the press is the nitro's (and so is not the horn). */
function press(ctx) {
  const { game, state } = ctx;
  if (state.phase !== "armed") return state.phase !== "done";    // (the nitro is used: the key stays quiet until it is over)
  try {
    if (!game.isRacing() || game.isPaused()) return false;
  } catch (e) { return false; }
  state.phase = "zoom";
  state.phaseMs = 0;
  // the effect's own clock is kept long enough for the whole sequence
  ctx.durationMs = Math.max(ctx.durationMs, ctx.elapsedMs + state.zoomMs + RELEASE_MS + 1000);
  ctx.remainingMs = ctx.durationMs - ctx.elapsedMs;
  state.fpv = ctx.engine.active.some((a) => a.effect.id === "first_person");   // (the camera is the first-person effect's)
  if (!state.fpv) {
    state.camDist = cameraDistance(ctx);
    dollyZoom(ctx, 0.0001);                      // (not exactly 0: the camera hook takes the zoom as "on")
  }
  state.sound = sounds.play(BUILDUP_SOUND);
  const b = state.button;
  if (b) { b.style.animation = "nos-press .25s ease-in forwards"; setTimeout(() => b.remove(), 300); }
  ctx.log?.("nitro!");
  return true;
}

/** The zoom is at its widest: the boost. */
function boost(ctx) {
  const { game, state } = ctx;
  state.phase = "release";
  state.phaseMs = 0;
  game.launchCar(BOOST);
  sounds.play(BOOM_SOUND, { gain: BOOM_GAIN });
  ctx.log?.("boost!");
}

/** One animation frame: runs from start() to stop(), so the camera and the flame move every drawn frame. */
function frame(ctx, now) {
  const { state, game } = ctx;
  state.raf = requestAnimationFrame((t) => frame(ctx, t));
  const dt = Math.min(100, Math.max(0, now - state.last));
  state.last = now;
  try {
    if (state.phase === "zoom") {
      state.phaseMs += dt;
      const t = Math.min(1, state.phaseMs / state.zoomMs);
      if (!state.fpv) dollyZoom(ctx, Math.max(0.0001, Math.pow(t, ZOOM_POWER)));
      if (t >= 1) boost(ctx);
    } else if (state.phase === "release") {
      state.phaseMs += dt;
      const t = Math.min(1, state.phaseMs / RELEASE_MS);
      if (!state.fpv) {
        const u = 1 - t;
        dollyZoom(ctx, Math.max(0.0001, u * u));
      }
      if (state.flame >= 0) {
        if (!state.flameOn && !state.flameDone && (game.getPhysics("launch") === 0 || state.phaseMs > KICK_WAIT_MS)) {
          state.flameMs = 0;
          lightFlame(ctx);
        } else if (state.flameOn) {
          state.flameMs += dt;
          const ft = state.flameMs / RELEASE_MS;
          if (ft >= 1) { hideFlame(ctx); state.flameDone = true; } else flickerFlame(ctx, null, ft);
        }
      }
      if (t >= 1) {
        resetCamera(ctx);
        hideFlame(ctx);
        state.phase = "done";
        ctx.engine.stopEffect(ID);
      }
    }
  } catch (err) {
    console.error("[chaos] nos_nitro frame failed:", err);
  }
}

export default {
  id: ID,
  name: "NOS Nitro",
  duration: DURATION_S,

  start(ctx) {
    const { state } = ctx;
    const stage = stageEl();
    Object.assign(state, {
      phase: "armed", phaseMs: 0, last: performance.now(), camMoved: false, camDist: 450, fpv: false, raf: 0, sound: null, zoomMs: ZOOM_MS,
      flame: -1, flameOn: false, flameDone: false, flameMs: 0, flameYaw: 0, flameSpec: EXHAUST.car,
    });
    sounds.load(BUILDUP_SOUND).then((buf) => { if (buf?.duration > 0.5) state.zoomMs = buf.duration * 1000; });
    sounds.load(BOOM_SOUND);
    const m = flameMesh();
    state.flame = ctx.game.spawnProp(m.verts, m.tris, FLAME_PAL, 0);   // (stays under the car body)
    if (state.flame >= 0) setProp(ctx, state.flame, "visible", false);
    state.style = document.createElement("style");
    state.style.textContent = STYLE;
    document.head.appendChild(state.style);
    state.button = makeButton(stage);
    state.claim = () => press(ctx);
    horn.claim = state.claim;
    state.raf = requestAnimationFrame((t) => { state.last = t; frame(ctx, t); });
  },

  // (keeps the effect alive while the sequence is playing, whatever the time left of the button says)
  tick(ctx) {
    const { state } = ctx;
    if (state.phase === "zoom" || state.phase === "release") {
      ctx.durationMs = Math.max(ctx.durationMs, ctx.elapsedMs + 1500);
      ctx.remainingMs = ctx.durationMs - ctx.elapsedMs;
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    cancelAnimationFrame(state.raf);
    state.sound?.stop();
    if (horn.claim === state.claim) horn.claim = null;
    if (state.flame >= 0) { hideFlame(ctx); game.dropProp(state.flame); }
    state.flame = -1;
    state.button?.remove();
    state.style?.remove();
    resetCamera(ctx);
  },
};
