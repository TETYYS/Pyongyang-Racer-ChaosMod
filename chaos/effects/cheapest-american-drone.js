// Flying american junk - a hostile drone is overhead and the only thing that can stop it is the Flakpanzer Gepard that appears
// beside the road. Your car is brought to a halt, the player gets out and climbs into the anti-aircraft gun, the picture switches to its
// night-vision camera and radar (spaag-interface.js), and once the drone is shot down the player climbs out again and gets back in the car.
//
//   0. warning  The policewoman: "Citizen, we've detected / american junk in the air" for WARN_MS. Nothing is done to the car meanwhile.
//   1. brake    The message is gone; the car's speed is damped to nothing and held (as the Traffic stop does). The game runs on while it slows down.
//   1b fly-by   Time stops. The X-47B (x47b-model.js, ~1300 triangles) appears in the sky and flies across; the free camera pans from the
//               chase view to it, closes in on it, "Your duty calls" is shown, the camera goes back to the chase view and the model is
//               removed (phase "sky"; every time is the SKY_* constants).
//   2. walk in  Time is stopped (game.setPaused, as in NOS Nitro; the game's music plays on until the interface opens) and the camera is the
//               SWF's free camera (game.setFreeCamera), following the player. The Gepard (spaag-model.js: flat colours like the other vehicles, ~5500 and
//               ~2000 triangles: the detailed mesh only when the camera is within SPAAG_LOD_DIST, nothing when it is out of the picture, see updateSpaag())
//               has been put at the SIDE of the road, FAR enough (SIDE_DIST) and a little behind the car, so that the chase camera doesn't see
//               it appear. The player (the stick man of the Monument effect, stick-man.js) climbs out on that side, walks over, climbs up
//               the gun's hull and disappears into the turret.
//      Skip     From the fly-by on, a "Skip cutscene [Space]" hint is shown; Space, Enter or a click on it jumps straight to 3 (skipCutscene()).
//   3. gun      The full-screen interface until the drone is down (or lost: it flies off). The game's sound is off meanwhile and the
//               interface plays its own ambience loop (chaos/assets/flak_background.wav).
//   4. walk out He climbs out, walks back, gets in the car; the camera follows him and then eases back to the normal chase view.
//   5. The Gepard is removed (it is out of the chase camera's view, so nobody sees it go), time runs again, the effect is over.
//
// * Where the Gepard stands: on the left or the right of the car (random; the other side if it doesn't fit), SIDE_DISTS units out, parallel
//   to the road. A spot is only taken if the ground there is level with the road and, where line-of-sight data exists for the track
//   (chaos/los.js), nothing (a building, a hillside) is between it and the car or above it.
// * Everything between the stop and the end runs on animation frames, not on the engine's tick (time is stopped), like NOS Nitro.
// * Needs the SWF patched with camFree (python tools/patch.py).
// * The engine fires `drone` events ({ phase: "spawn" | "gun" | "destroyed" | "lost" | "back" }).

import { playerPose } from "../track.js";
import { sounds } from "../sound.js";
import { horn } from "../horn.js";
import { loadLos } from "../los.js";
import { loadHead, StickWalker, HEAD_WIDTH } from "./stick-man.js";
import { loadSpaag, loadShotList } from "./spaag-model.js";
import { loadX47b } from "./x47b-model.js";
import { SpaagInterface } from "./spaag-interface.js";

const ID = "cheapest_american_drone";
const PHYS = "chaosmod.CarPhysics";
const rad2deg = 180 / Math.PI;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

const DURATION_S = 45;               // (only the braking runs on the engine's clock: time stands still afterwards)
const STOP_TAU_S = 0.3;              // the car's speed dies away with this time constant
const HOLD_AFTER_MS = 900;           // after this the car is held at 0
const STOP_SPEED = 60;               // units/s: slower than this (after HOLD_AFTER_MS) is stopped
const BRAKE_MAX_MS = 5000;           // ... and never longer than this
const SIDE_DISTS = [1050, 1350, 1750];   // how far from the car's middle the Gepard stands (the chase camera sees ~500 to the side at the car)
const ALONG = [-260, -120];          // ... and how far ahead (negative = behind) of the car, random in range
const SPAAG_HALF_W = 155, SPAAG_HALF_L = 280;   // the hull's footprint (spaag.json: 310 wide, ~560 long)
const SPAAG_TOP = 195;               // height of the turret roof, where the crew goes in (the man's feet)
// what is drawn of it (updateSpaag): the camera's distance for the detailed mesh, a bound round the hull, and the widest the picture can be
const SPAAG_LOD_DIST = 800, SPAAG_LOD_HYST = 0.12;
const SPAAG_MID = 100, SPAAG_RADIUS = 360;
const SPAAG_VIEW_HALF = 62 * Math.PI / 180;          // (the picture is 74.5 degrees across at 760x500, ~85 at 16:9, ~100 at 21:9: half of that, with margin)
const MAX_SLOPE = 110;               // the ground under the vehicle may vary this much (and from the road's height)
const DOOR_OUT = 112;                // the man steps out this far from the middle of the car
const WALK_SPEED = 270;              // units/s
const CLIMB_S = 1.6;
const CAM_BACK = 400, CAM_UP = 175, CAM_LOOK_UP = 95;   // the follow camera: behind the man, above him, looking at his chest
const CAM_POS_TAU = 0.42, CAM_LOOK_TAU = 0.2, CAM_TURN_TAU = 0.5;
const CAM_RETURN_S = 1.0;            // the camera eases back to the chase view this long
const CHASE_BACK = 200, CHASE_UP = 200, CHASE_LOOK_UP = 150;   // where the game's own chase camera stands (see first-person.js)
const MISS_TEXT = "Masikryong resort is hit!\rYou allow this!";   // the policewoman's message (and a penalty point) when the drone is not shot down
const FAIL_STOP_MS = 600;            // (nothing fits: the car is released after this)
const GUIDE_WARNING = 3;             // RGuideWindow.WRONG: the policewoman holding up a warning
const WARN_TEXT = "Citizen, we've detected\ramerican junk in the air";   // \r = new line; the pop-up text box fits two short lines
const DUTY_TEXT = "Your duty calls";
const WARN_MS = 3500;                // the first message is up this long; the player drives on untouched, the car is only stopped after it
// the fly-by: the X-47B appears in the sky (SKY_DIST units away across the countryside, SKY_UP above the road: a speck at 16000), the camera
// pans to it, dollies in on it, the second message is shown, and the camera goes back to the chase view
const SKY_DIST = 16000, SKY_UP = 5000;
const SKY_ANGLE = [35, 80];          // degrees off the car's heading, to the left or right (random)
const SKY_SPEED = 2800;              // units/s: it flies across the view
const SKY_PAN_S = 1.8, SKY_ZOOM_S = 2.4, SKY_HOLD_S = 2.8, SKY_RETURN_S = 1.5;
const SKY_CLOSE = 1900;              // the camera ends this far from it ...
const SKY_CLOSE_SIDE = 0.35, SKY_CLOSE_DOWN = 0.12;   // ... a little to the side and below it (so the wings show)

let loading = null;                  // { model, plane, head, shots, errors } shared by every activation
function ensureAssets() {
  if (loading) return loading;
  loading = { model: null, plane: null, planeError: null, head: null, headError: null, shots: null, error: null };
  loadX47b().then((m) => { loading.plane = m; }, (e) => { loading.planeError = e; console.warn("[chaos] x47b:", e); });
  loadSpaag().then((m) => { loading.model = m; }, (e) => { loading.error = e; console.warn("[chaos] spaag:", e); });
  loadHead(HEAD_WIDTH).then((h) => { loading.head = h; }, (e) => { loading.headError = e; console.warn("[chaos] stick man:", e); });
  loadShotList().then((s) => { loading.shots = s; for (const n of s) sounds.load(n); });
  sounds.load("rpg_explosion");
  sounds.load("flak_background.wav");
  sounds.load("flak_turning.wav");
  sounds.load("flak_zoom.wav");
  sounds.load("flak_pre_lock.wav");
  sounds.load("flak_stage2.wav");
  return loading;
}

const setProp = (ctx, n, prop, v) => ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v);

/** Ground height at (x, z), or null if the game can't say (off the map). */
function groundAt(ctx, x, z) {
  const y = ctx.bridge.call(ctx.game.client("m_Terrain.GetHeightInfo"), [x, z]);
  return typeof y === "number" && Number.isFinite(y) ? y : null;
}

// -- where the gun stands ------------------------------------------------------------------------------------------------------------
/**
 * Tries the spot `dist` out on `side` (+1 = the car's left, -1 = right): returns { x, z, y, pitch, yawDeg, ... } or null. The vehicle stands
 * parallel to the road, its front where the car's front points.
 */
function trySpot(ctx, p, side, dist, along) {
  const { state } = ctx;
  const hl = Math.hypot(p.hx, p.hz) || 1;
  const h = [p.hx / hl, p.hz / hl];
  const left = [-h[1], h[0]];
  const lat = [left[0] * side, left[1] * side];
  const cx = p.x + h[0] * along + lat[0] * dist, cz = p.z + h[1] * along + lat[1] * dist;
  const at = (a, l) => [cx + h[0] * a + lat[0] * l, cz + h[1] * a + lat[1] * l];
  const pts = { c: at(0, 0), f: at(SPAAG_HALF_L, 0), b: at(-SPAAG_HALF_L, 0), l: at(0, SPAAG_HALF_W), r: at(0, -SPAAG_HALF_W) };
  const gh = {};
  for (const [k, [x, z]] of Object.entries(pts)) { gh[k] = groundAt(ctx, x, z); if (gh[k] == null) return null; }
  const hs = Object.values(gh);
  const carY = groundAt(ctx, p.x, p.z) ?? gh.c;
  if (Math.max(...hs) - Math.min(...hs) > MAX_SLOPE || Math.abs(gh.c - carY) > MAX_SLOPE * 1.4) return null;
  const los = state.los;
  if (los) {
    const door = at(0, -(SPAAG_HALF_W + 45));
    const clear = (a, ay, b, by) => los.clear(a[0], ay, a[1], b[0], by, b[1]);
    if (!clear([p.x, p.z], carY + 70, pts.c, gh.c + 120)) return null;                       // the car sees the gun
    if (!clear([p.x, p.z], carY + 60, door, (groundAt(ctx, door[0], door[1]) ?? gh.c) + 60)) return null;   // and the way is open
    for (const k of ["c", "f", "b"]) {
      const [x, z] = pts[k];
      if (!los.clear(x, gh[k] + 900, z, x, gh[k] + 30, z)) return null;                      // nothing above it (a roof, a bridge)
    }
  }
  const half = SPAAG_HALF_L;
  return {
    x: cx, z: cz, y: Math.max(gh.c, (gh.f + gh.b) / 2), pitch: Math.atan2(gh.f - gh.b, 2 * half),
    yaw: Math.atan2(-h[0], -h[1]), h, left, lat, carY, flat: Math.max(...hs) - Math.min(...hs),
  };
}

function chooseSpot(ctx, p) {
  const sides = Math.random() < 0.5 ? [1, -1] : [-1, 1];
  for (const dist of SIDE_DISTS) {
    for (const side of sides) {
      const along = ALONG[0] + Math.random() * (ALONG[1] - ALONG[0]);
      const spot = trySpot(ctx, p, side, dist, along);
      if (spot) return { ...spot, side, dist };
    }
  }
  return null;
}

/**
 * The Gepard exists as every level of detail of the model (spaag.json: ~5500 and ~2000 triangles), all hidden but at most one: see
 * updateSpaag(). Every drawn triangle costs ~8 us a frame, so the 5500 are only drawn when the camera is close.
 */
function spawnSpaag(ctx, spot) {
  const { game, state } = ctx;
  const meshes = [];
  for (const lod of loading.model.lods) {
    const n = game.spawnProp(lod.verts, lod.tris, loading.model.pal);
    if (n < 0) { for (const m of meshes) game.dropProp(m); return false; }
    game.setPropSingleSided(n);
    setProp(ctx, n, "visible", false);
    setProp(ctx, n, "x", spot.x); setProp(ctx, n, "z", spot.z); setProp(ctx, n, "y", spot.y);
    setProp(ctx, n, "rotationY", spot.yaw * rad2deg);
    setProp(ctx, n, "rotationX", spot.pitch * rad2deg);
    meshes.push(n);
  }
  state.spaagMeshes = meshes;
  state.spaag = meshes[0];
  state.spaagShown = -1;
  state.spaagHold = false;
  updateSpaag(ctx);
  return true;
}

/** Shows level of detail `lod` of the Gepard (0 = the most detailed; -1 = none). Only changes what changed. */
function showSpaag(ctx, lod) {
  const { state } = ctx;
  if (!state.spaagMeshes || state.spaagShown === lod) return;
  state.spaagMeshes.forEach((n, i) => { if ((i === lod) !== (i === state.spaagShown)) setProp(ctx, n, "visible", i === lod); });
  state.spaagShown = lod;
}

/**
 * Which mesh of the Gepard is drawn, by where the camera is: nothing if it is out of the picture (behind the camera or to the side: the
 * game still projects every triangle of a mesh that is visible, drawn or not), the detailed one when the camera is near, the simple
 * one beyond SPAAG_LOD_DIST. (Not while the gun interface is up: it is under it and stays hidden.)
 */
function updateSpaag(ctx) {
  const { state } = ctx;
  if (!state.spaagMeshes || state.spaagHold) return;
  const v = state.view, s = state.spot;
  if (!v || !s) { showSpaag(ctx, 0); return; }
  const dx = s.x - v.pos.x, dy = s.y + SPAAG_MID - v.pos.y, dz = s.z - v.pos.z;
  const fx = v.look.x - v.pos.x, fy = v.look.y - v.pos.y, fz = v.look.z - v.pos.z;
  const d = Math.hypot(dx, dy, dz) || 1, fl = Math.hypot(fx, fy, fz) || 1;
  const angle = Math.acos(clamp((dx * fx + dy * fy + dz * fz) / (d * fl), -1, 1));
  const visible = d < SPAAG_RADIUS * 1.3 || angle < SPAAG_VIEW_HALF + Math.asin(Math.min(1, SPAAG_RADIUS / d));
  if (!visible) { showSpaag(ctx, -1); return; }
  const last = state.spaagMeshes.length - 1;
  const near = d < SPAAG_LOD_DIST * (state.spaagShown === 0 ? 1 + SPAAG_LOD_HYST : 1 - SPAAG_LOD_HYST);
  showSpaag(ctx, near ? 0 : Math.min(1, last));
}

/** Moves the free camera and remembers where it is (updateSpaag). */
function setCam(ctx, pos, look) {
  ctx.state.view = { pos, look };
  ctx.game.setFreeCamera(pos, look);
}

// -- the sequence --------------------------------------------------------------------------------------------------------------------
const gamePlayer = () => document.querySelector("#stage ruffle-player, ruffle-player");

function emit(ctx, phase) {
  ctx.engine.dispatchEvent(new CustomEvent("drone", { detail: { phase } }));
}

function freeze(ctx) {
  const { game, state } = ctx;
  game.setPaused(true);
  state.paused = game.isPaused();
  if (state.paused) state.freezeAt = performance.now();
  return state.paused;       // (the game's music plays on while the man walks)
}

/**
 * The race clock: of the whole effect only the time from arming the gun to the drone's shutdown counts. The game's pause already keeps the
 * whole frozen stretch off the clock, so that is given back minus the time the car took to stop (which ran on the clock).
 */
function fixClock(ctx) {
  const { game, state } = ctx;
  if (state.clockFixed || !state.freezeAt) return;
  state.clockFixed = true;
  const ui = state.ui;
  const engaged = ui && ui.armedAt != null ? (ui.endedAt ?? performance.now()) - ui.armedAt : state.engageMs || 0;
  const braked = state.brakeAt ? state.freezeAt - state.brakeAt : 0;
  game.shiftTimer(braked - engaged);
  ctx.log?.(`clock: ${Math.round(engaged)} ms counted, ${Math.round(braked)} ms of braking not`);
}

/** The game's sound is turned off for the time the interface is up. */
function muteGame(ctx) {
  const { state } = ctx;
  const pl = gamePlayer();
  if (pl && state.volume == null) { state.volume = pl.volume; pl.volume = 0; }
}

function unmuteGame(ctx) {
  const { state } = ctx;
  if (state.volume == null) return;
  const pl = gamePlayer();
  if (pl) pl.volume = state.volume;
  state.volume = null;
}

function unfreeze(ctx) {
  const { game, state } = ctx;
  if (state.paused) {
    game.setPaused(false);              // (the game takes the paused time off the race clock by itself)
    fixClock(ctx);
  }
  state.paused = false;
  unmuteGame(ctx);
}

/** The camera follows the man. `dt` s. */
function followCamera(ctx, dt) {
  const { game, state } = ctx;
  const w = state.walker?.now;
  if (!w) return;
  const gy = groundAt(ctx, w.x, w.z) ?? state.gy;
  state.gy = gy;
  const look = { x: w.x, y: gy + w.y + CAM_LOOK_UP, z: w.z };
  // the way he faces, smoothed (it flips at every turn of the walk)
  const a = Math.atan2(w.dir[0], w.dir[1]);
  let d = a - state.camYaw;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  state.camYaw += d * (1 - Math.exp(-dt / CAM_TURN_TAU));
  const want = { x: look.x - Math.sin(state.camYaw) * CAM_BACK, y: look.y + CAM_UP - CAM_LOOK_UP, z: look.z - Math.cos(state.camYaw) * CAM_BACK };
  const floor = groundAt(ctx, want.x, want.z);
  if (floor != null) want.y = Math.max(want.y, floor + 70);
  const kp = 1 - Math.exp(-dt / CAM_POS_TAU), kl = 1 - Math.exp(-dt / CAM_LOOK_TAU);
  for (const k of ["x", "y", "z"]) { state.camPos[k] += (want[k] - state.camPos[k]) * kp; state.camLook[k] += (look[k] - state.camLook[k]) * kl; }
  setCam(ctx, state.camPos, state.camLook);
}

/** The game's own chase camera's pose behind the (stopped) car. */
function chasePose(ctx) {
  const { bridge, game } = ctx;
  const p = playerPose(ctx);
  const n = Math.hypot(p.hx, p.hz) || 1;
  const y = bridge.num(game.player("currState.loc.y"), 0);
  return {
    pos: { x: p.x - p.hx / n * CHASE_BACK, y: y + CHASE_UP, z: p.z - p.hz / n * CHASE_BACK },
    look: { x: p.x, y: y + CHASE_LOOK_UP, z: p.z },
  };
}

function startWalkIn(ctx) {
  const { state } = ctx;
  const s = state.spot, p = state.p;
  const seat = [p.x + s.lat[0] * 20, p.z + s.lat[1] * 20];
  const door = [p.x + s.lat[0] * DOOR_OUT, p.z + s.lat[1] * DOOR_OUT];
  const stand = [s.x - s.lat[0] * (SPAAG_HALF_W + 50), s.z - s.lat[1] * (SPAAG_HALF_W + 50)];
  const top = [s.x - s.lat[0] * 55, s.z - s.lat[1] * 55];
  state.route = { seat, door, stand, top, toGun: s.lat, toCar: [-s.lat[0], -s.lat[1]] };
  const { toGun } = state.route;
  state.walker.playScript([
    { kind: "out", from: seat, to: door, dir: toGun },
    { kind: "walk", from: door, to: stand, speed: WALK_SPEED },
    { kind: "stand", at: stand, dir: toGun, dur: 0.25 },
    { kind: "climb", from: stand, to: top, y0: 0, y1: SPAAG_TOP, dur: CLIMB_S, dir: toGun },
  ]);
}

function startWalkOut(ctx) {
  const { state } = ctx;
  const r = state.route;
  state.walker.playScript([
    { kind: "climb", from: r.top, to: r.stand, y0: SPAAG_TOP, y1: 0, dur: CLIMB_S, dir: r.toGun },
    { kind: "walk", from: r.stand, to: r.door, speed: WALK_SPEED },
    { kind: "in", from: r.door, to: r.seat, dir: r.toCar },
  ]);
  state.phase = "walkOut";
  state.phaseMs = 0;
}

function startGun(ctx) {
  const { state } = ctx;
  state.phase = "gun";
  state.phaseMs = 0;
  emit(ctx, "gun");
  hideSkipHint(ctx);
  muteGame(ctx);
  state.spaagHold = true;
  showSpaag(ctx, -1);                                                                            // (it is under the interface: ~5500 triangles cost ~17 ms a frame)
  state.ui = new SpaagInterface({
    stage: document.getElementById("stage") || document.body,
    sounds,
    shots: loading.shots || [],
    onDone: (hit) => endGun(ctx, hit),
  });
  state.ui.start();
}

function endGun(ctx, hit) {
  const { state } = ctx;
  const ui = state.ui;
  state.engageMs = ui && ui.armedAt != null ? (ui.endedAt ?? performance.now()) - ui.armedAt : 0;
  ui?.destroy();
  state.ui = null;
  unmuteGame(ctx);
  state.spaagHold = false;
  updateSpaag(ctx);
  state.hit = hit;
  emit(ctx, hit ? "destroyed" : "lost");
  ctx.log?.(hit ? "drone shot down" : "drone got away");
  startWalkOut(ctx);
}

function finish(ctx) {
  const { game, state } = ctx;
  if (state.phase === "done") return;
  state.phase = "done";
  cancelAnimationFrame(state.raf);
  hideSkipHint(ctx);
  game.releaseFreeCamera();
  dropSpaag(ctx);
  unfreeze(ctx);
  // the drone got away: the policewoman says so and it counts as a violation (shown once the game runs again)
  if (!state.hit) ctx.engine.violations.report("drone", MISS_TEXT);
  emit(ctx, "back");
  ctx.engine.stopEffect(ID);
}

// -- skipping the cutscene -----------------------------------------------------------------------------------------------------------
// From the fly-by on (time is frozen) the player can skip straight to the gun interface: Space or Enter, or a click / tap on the hint.
// (Space comes through horn.claim: horn.js swallows it before any other listener sees it.)
const SKIP_STYLE = `
.drone-skip { position: absolute; left: 50%; bottom: 6%; transform: translateX(-50%); z-index: 8; display: flex; align-items: center; gap: .7em;
  padding: .55em 1.1em; color: #fff; background: rgba(8, 10, 12, .72); border: 1px solid rgba(255,255,255,.55); border-radius: 2em; cursor: pointer;
  user-select: none; font: 700 max(13px, 2cqw)/1 system-ui, sans-serif; letter-spacing: .03em; text-shadow: 0 1px 2px rgba(0,0,0,.8);
  opacity: 0; animation: drone-skip-in .4s .3s ease-out forwards; }
.drone-skip:hover { background: rgba(40, 44, 48, .85); border-color: #fff; }
.drone-skip kbd { padding: .25em .6em; font: inherit; font-size: .85em; border-radius: .35em; background: #f4f4f4; color: #111; text-shadow: none; }
.drone-skip svg { width: 1em; height: 1em; fill: currentColor; }
@keyframes drone-skip-in { from { opacity: 0; transform: translateX(-50%) translateY(.6em); } to { opacity: 1; transform: translateX(-50%); } }`;

const skippable = (ctx) => ctx.state.phase === "sky" || ctx.state.phase === "walkIn";

function showSkipHint(ctx) {
  const { state } = ctx;
  if (state.skip || !skippable(ctx)) return;
  const stage = document.getElementById("stage") || document.body;
  const style = document.createElement("style");
  style.textContent = SKIP_STYLE;
  document.head.appendChild(style);
  const el = document.createElement("div");
  el.className = "drone-skip";
  el.innerHTML = `<svg viewBox="0 0 16 16"><path d="M1 2l7 6-7 6zM8 2l7 6-7 6z"/></svg><span>Skip cutscene</span><kbd>Space</kbd>`;
  el.addEventListener("pointerdown", (e) => e.stopPropagation());
  el.addEventListener("click", (e) => { e.stopPropagation(); skipCutscene(ctx); });
  stage.appendChild(el);
  const onKey = (e) => {
    if (e.code !== "Enter" && e.code !== "NumpadEnter") return;
    if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]"))) return;
    if (!skippable(ctx)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    skipCutscene(ctx);
  };
  window.addEventListener("keydown", onKey, true);
  state.skip = { el, style, onKey };
}

function hideSkipHint(ctx) {
  const s = ctx.state.skip;
  if (!s) return;
  window.removeEventListener("keydown", s.onKey, true);
  s.el.remove();
  s.style.remove();
  ctx.state.skip = null;
}

/** Jumps from the fly-by or the walk to the gun straight into the interface. */
function skipCutscene(ctx) {
  const { game, state } = ctx;
  if (!skippable(ctx)) return;
  ctx.log?.(`cutscene skipped (${state.phase})`);
  if (state.phase === "sky") {
    if (state.dutyShown === true) game.hideGuide();
    state.dutyShown = "gone";
    dropPlane(ctx);
    startWalkSequence(ctx);                    // (puts the Gepard and the man in place; the gun's walk-out needs both)
    if (state.phase !== "walkIn") return;      // (it failed and the effect is over)
  }
  state.walker?.hide();
  startGun(ctx);
}

function dropSpaag(ctx) {
  const { game, state } = ctx;
  for (const n of state.spaagMeshes || []) game.dropProp(n);
  state.spaagMeshes = null;
  state.spaag = null;
  for (const n of state.walker?.propNumbers || []) game.dropProp(n);
  state.walker = null;
}

/** One animation frame; runs from the stop of the car until the end (time is stopped, so not on the engine's tick). */
function frame(ctx, now) {
  const { game, state } = ctx;
  state.raf = requestAnimationFrame((t) => frame(ctx, t));
  const dt = clamp((now - state.last) / 1000, 0, 0.1);
  state.last = now;
  state.phaseMs += dt * 1000;
  try {
    if (state.phase === "sky") {
      skyFrame(ctx);
    } else if (state.phase === "walkIn") {
      const done = state.walker.update(dt * 1000);
      followCamera(ctx, dt);
      if (done) startGun(ctx);
    } else if (state.phase === "walkOut") {
      const done = state.walker.update(dt * 1000);
      followCamera(ctx, dt);
      if (done) {
        state.phase = "camBack";
        state.phaseMs = 0;
        state.camFrom = { pos: { ...state.camPos }, look: { ...state.camLook } };
      }
    } else if (state.phase === "camBack") {
      const k = clamp(state.phaseMs / (CAM_RETURN_S * 1000), 0, 1);
      const e = k * k * (3 - 2 * k);
      const to = chasePose(ctx), from = state.camFrom;
      const mix = (a, b) => ({ x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e, z: a.z + (b.z - a.z) * e });
      setCam(ctx, mix(from.pos, to.pos), mix(from.look, to.look));
      if (k >= 1) finish(ctx);
    }
    if (state.phase === "walkIn" || state.phase === "walkOut" || state.phase === "camBack") updateSpaag(ctx);
  } catch (err) {
    console.error("[chaos] cheapest_american_drone frame failed:", err);
    state.errors = (state.errors || 0) + 1;
    if (state.errors > 5) finish(ctx);
  }
}

// -- the fly-by ----------------------------------------------------------------------------------------------------------------------
const lerp3 = (a, b, k) => ({ x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k });
const smooth = (k) => { k = clamp(k, 0, 1); return k * k * (3 - 2 * k); };

/** Puts the X-47B in the sky and works out its flight and the camera's close-up. False if it can't be drawn (then there is no fly-by). */
function spawnPlane(ctx) {
  const { game, state } = ctx;
  const m = loading.plane;
  if (!m) return false;
  const n = game.spawnProp(m.verts, m.tris, m.pal);
  if (n < 0) return false;
  game.setPropSingleSided(n);
  const p = state.p, ch = state.chase;
  const hl = Math.hypot(p.hx, p.hz) || 1;
  const a = (SKY_ANGLE[0] + Math.random() * (SKY_ANGLE[1] - SKY_ANGLE[0])) / rad2deg * (Math.random() < 0.5 ? 1 : -1);
  const dir = [(p.hx * Math.cos(a) - p.hz * Math.sin(a)) / hl, (p.hx * Math.sin(a) + p.hz * Math.cos(a)) / hl];
  const y0 = (groundAt(ctx, p.x, p.z) ?? state.spot.carY) + SKY_UP;
  const start = { x: p.x + dir[0] * SKY_DIST, y: y0, z: p.z + dir[1] * SKY_DIST };
  // it flies across the view (at right angles to the line of sight from the camera), to the left or to the right
  const los = [start.x - ch.pos.x, start.z - ch.pos.z];
  const ll = Math.hypot(los[0], los[1]) || 1;
  const sgn = Math.random() < 0.5 ? 1 : -1;
  const fly = [-los[1] / ll * sgn, los[0] / ll * sgn];
  // the camera's close-up position, relative to the plane: back along the first line of sight, a little to the side and below
  const u = { x: los[0] / ll, z: los[1] / ll };
  const dy = start.y - ch.pos.y;
  const dl = Math.hypot(ll, dy) || 1;
  const back = { x: -u.x * ll / dl, y: -dy / dl, z: -u.z * ll / dl };
  const side = { x: -u.z, y: 0, z: u.x };
  state.sky = {
    prop: n, start, fly, t: 0,
    close: {
      x: back.x * SKY_CLOSE + side.x * SKY_CLOSE * SKY_CLOSE_SIDE,
      y: back.y * SKY_CLOSE - SKY_CLOSE * SKY_CLOSE_DOWN,
      z: back.z * SKY_CLOSE + side.z * SKY_CLOSE * SKY_CLOSE_SIDE,
    },
    pose: null,
  };
  setProp(ctx, n, "rotationY", Math.atan2(fly[0], fly[1]) * rad2deg);   // (at rotationY = a the nose points along (sin a, cos a); measured in the game)
  placePlane(ctx, 0);
  return true;
}

function planePos(sky, t) {
  return { x: sky.start.x + sky.fly[0] * SKY_SPEED * t, y: sky.start.y, z: sky.start.z + sky.fly[1] * SKY_SPEED * t };
}

function placePlane(ctx, t) {
  const sky = ctx.state.sky;
  const q = planePos(sky, t);
  setProp(ctx, sky.prop, "x", q.x); setProp(ctx, sky.prop, "y", q.y); setProp(ctx, sky.prop, "z", q.z);
}

function dropPlane(ctx) {
  const { game, state } = ctx;
  if (state.sky && state.sky.prop >= 0) game.dropProp(state.sky.prop);
  state.sky = null;
}

/** The camera's pose `t` s into the fly-by. */
function skyPose(ctx, t) {
  const { state } = ctx;
  const sky = state.sky, ch = state.chase;
  const P = planePos(sky, t);
  const near = { x: P.x + sky.close.x, y: P.y + sky.close.y, z: P.z + sky.close.z };
  const tZoom = SKY_PAN_S, tHold = SKY_PAN_S + SKY_ZOOM_S, tBack = tHold + SKY_HOLD_S;
  if (t < tZoom) return { pos: ch.pos, look: lerp3(ch.look, P, smooth(t / SKY_PAN_S)) };            // pan
  if (t < tHold) return { pos: lerp3(ch.pos, near, smooth((t - tZoom) / SKY_ZOOM_S)), look: P };     // zoom in
  if (t < tBack) return { pos: near, look: P };                                                       // hold
  if (!sky.back) sky.back = { pos: sky.pose.pos, look: sky.pose.look };
  const e = smooth((t - tBack) / SKY_RETURN_S);                                                       // back to the chase view
  return { pos: lerp3(sky.back.pos, ch.pos, e), look: lerp3(sky.back.look, ch.look, e) };
}

function startSky(ctx) {
  const { state } = ctx;
  state.phase = "sky";
  state.phaseMs = 0;
  state.dutyShown = false;
  ctx.log?.("X-47B fly-by");
}

function skyFrame(ctx) {
  const { game, state } = ctx;
  const sky = state.sky;
  const t = state.phaseMs / 1000;
  sky.t = t;
  placePlane(ctx, t);
  const tHold = SKY_PAN_S + SKY_ZOOM_S, tBack = tHold + SKY_HOLD_S, tEnd = tBack + SKY_RETURN_S;
  if (t >= tHold && !state.dutyShown) { state.dutyShown = true; game.showGuide(GUIDE_WARNING, DUTY_TEXT); }
  if (t >= tBack && state.dutyShown === true) { state.dutyShown = "gone"; game.hideGuide(); }
  const pose = skyPose(ctx, Math.min(t, tEnd));
  sky.pose = pose;
  setCam(ctx, pose.pos, pose.look);
  if (t >= tEnd) {
    dropPlane(ctx);
    startWalkSequence(ctx);
  }
}

/** The car has stopped, time is frozen: the fly-by (if the model loaded), then the stick man's walk to the Gepard. */
function begin(ctx) {
  const { game, state } = ctx;
  const p = playerPose(ctx);
  state.p = p;
  const spot = chooseSpot(ctx, p);
  if (!spot) { ctx.log?.("no room for the Flakpanzer"); state.phase = "none"; return; }
  state.spot = spot;
  if (!freeze(ctx)) { state.phase = "none"; return; }
  state.gy = spot.carY;
  state.claim = () => {
    if (skippable(ctx)) { skipCutscene(ctx); return true; }       // Space skips the cutscene
    return state.phase !== "brake" && state.phase !== "load";
  };
  horn.claim = state.claim;
  state.chase = chasePose(ctx);
  state.camPos = { ...state.chase.pos };
  state.camLook = { ...state.chase.look };
  state.camYaw = Math.atan2(p.hx, p.hz);
  state.last = performance.now();
  state.raf = requestAnimationFrame((t) => { state.last = t; frame(ctx, t); });
  if (spawnPlane(ctx)) {
    setCam(ctx, state.camPos, state.camLook);
    startSky(ctx);
  } else {
    startWalkSequence(ctx);
  }
  showSkipHint(ctx);
}

/** Gepard and stick man appear (out of the chase camera's view) and the man gets out of the car. */
function startWalkSequence(ctx) {
  const { game, state } = ctx;
  const spot = state.spot;
  const fail =(why) => {                             // (no penalty: the player did nothing wrong)
    ctx.log?.(why);
    dropSpaag(ctx);
    state.hit = true;
    finish(ctx);
  };
  if (!spawnSpaag(ctx, spot)) return fail("Flakpanzer failed: " + game.getPhysics("lastError"));
  if (loading.head) {
    const w = new StickWalker(ctx, loading.head, (x, z) => (state.gy = groundAt(ctx, x, z) ?? state.gy));
    if (w.ok) state.walker = w; else { for (const n of w.propNumbers) game.dropProp(n); }
  }
  if (!state.walker) return fail("stick man failed");
  state.gy = spot.carY;
  // the camera is where the chase camera stands (state.camPos / camLook, set in begin) and moves to follow the man
  setCam(ctx, state.camPos, state.camLook);
  state.phase = "walkIn";
  state.phaseMs = 0;
  startWalkIn(ctx);
  emit(ctx, "spawn");
  ctx.log?.(`Flakpanzer ${spot.side > 0 ? "left" : "right"}, ${spot.dist} out`);
}

export default {
  id: ID,
  name: "Flying american junk",
  duration: DURATION_S,
  exclusive: "cutscene",     // never together with the Monument: queued (engine.js)

  start(ctx) {
    const { state, game, bridge } = ctx;
    Object.assign(state, {
      phase: "load", phaseMs: 0, brakeMs: 0, last: 0, raf: 0, spaag: null, walker: null, spot: null, p: null, route: null, ui: null,
      spaagMeshes: null, spaagShown: -1, spaagHold: false, view: null,
      paused: false, volume: null, claim: null, freezeAt: 0, brakeAt: 0, engageMs: 0, clockFixed: false, hit: false, los: null, gy: 0, errors: 0,
      sky: null, chase: null, warnMs: 0, dutyShown: false, skip: null,
    });
    ensureAssets();
    loadLos(bridge.num("common.RGameCommon::g_TrackID", 1)).then((l) => { state.los = l || null; });
    // First Person owns the camera too (and hides the car): it ends here
    if (ctx.engine.active.some((a) => a.effect.id === "first_person")) ctx.engine.stopEffect("first_person");
    if (!game.isRacing()) { state.phase = "none"; }
  },

  tick(ctx, dtMs) {
    const { game, state, bridge } = ctx;
    if (state.phase === "none") { state.noneMs = (state.noneMs || 0) + dtMs; if (state.noneMs > FAIL_STOP_MS) ctx.engine.stopEffect(ID); return; }
    if (state.phase === "load") {
      if (loading.error || (loading.headError && !loading.head)) { ctx.log?.("assets failed"); state.phase = "none"; return; }
      if (!loading.model || !(loading.head || loading.headError) || !loading.shots || !(loading.plane || loading.planeError)) return;      // still loading
      state.phase = "warn";
      state.warnMs = 0;
      game.showGuide(GUIDE_WARNING, WARN_TEXT);         // the policewoman; the player is not touched while she is up
      ctx.log?.("warning");
    }
    if (state.phase === "warn") {
      if (!game.isRacing()) return;
      state.warnMs += dtMs;
      if (state.warnMs < WARN_MS) return;
      game.hideGuide();
      state.phase = "brake";
      state.brakeMs = 0;
      state.brakeAt = performance.now();
      ctx.log?.("brake");
    }
    if (state.phase !== "brake" || !game.isRacing()) return;
    // the car is brought to a halt and held
    const p = playerPose(ctx);
    const out = bridge.get(game.player("isCarOut")) === true;
    state.brakeMs += dtMs;
    const k = state.brakeMs > HOLD_AFTER_MS ? 0 : Math.exp(-Math.min(dtMs, 100) / 1000 / STOP_TAU_S);
    if (!out) game.setPlayerVelocity(p.vx * k, p.vz * k);
    const speed = Math.hypot(p.vx, p.vz) * 12;
    if (out) return;
    if ((state.brakeMs > HOLD_AFTER_MS && speed < STOP_SPEED) || state.brakeMs > BRAKE_MAX_MS) begin(ctx);
  },

  stop(ctx) {
    const { game, state } = ctx;
    cancelAnimationFrame(state.raf);
    const ui = state.ui;
    if (ui && ui.armedAt != null) state.engageMs = (ui.endedAt ?? performance.now()) - ui.armedAt;   // (stopped from outside while the gun was up)
    ui?.destroy();
    state.ui = null;
    if (horn.claim === state.claim) horn.claim = null;
    hideSkipHint(ctx);
    if (state.phase === "warn" || (state.phase === "sky" && state.dutyShown === true)) game.hideGuide();   // (a message is up)
    dropPlane(ctx);
    if (state.phase !== "done" && state.phase !== "load" && state.phase !== "brake" && state.phase !== "none") game.releaseFreeCamera();
    dropSpaag(ctx);
    unfreeze(ctx);
  },
};
