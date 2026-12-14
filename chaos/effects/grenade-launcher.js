// Grenade launcher - the Monument's stick man (Trollface head, grenade-launcher-model.js) leans out of the left window of your car with a rough
// white grenade launcher, and you shoot with it while you drive.
//
// * You get START_AMMO grenades. Triggering the effect again while it runs adds that many more.
// * Aiming is on while you HOLD THE RIGHT MOUSE BUTTON over the game (the mouse is captured meanwhile, pointer lock): the man comes out, the
//   camera leaves the chase view and stands behind him looking along the launcher - so you can aim ANYWHERE round the car, also behind it -
//   with a crosshair in the middle of the picture, and the mouse swings the launcher round (AZ) and up / down (EL_MIN .. EL_MAX). The aim is
//   relative to the car, so it turns with it. The moment you let go the camera goes back to the chase view and he ducks in (the launcher
//   stays where it was). The keys A / D and W / S also move it, and bring him out for a moment. The HUD in the corner is
//   a launcher icon, the number of grenades left and "[right click]" below it (the icon dims while he reloads).
//   In First Person the aiming camera is his eyes instead (his head is hidden so it does not fill the picture; the launcher is in front of
//   you) and there is no crosshair; the man is not shown at all while you are not aiming, as the car is not either.
// * Fire with the left mouse button while aiming, or F. The man needs RELOAD_MS between two shots. The grenade leaves the muzzle with
//   MUZZLE_SPEED on top of the car's own speed (so what you throw sideways at speed still flies along with the car) and falls under GRAVITY. It
//   goes off when it touches the ground, a wall, or a vehicle (any vehicle another effect has registered, targets.js: the Heavy Traffic cars, the
//   Road Rage car, the police vans; they are destroyed as by a rocket, and so is everything within SPLASH_R of the blast), or after FUSE_S in the
//   air. It never hurts your own car.
// * The effect has no time limit: it lasts as long as you have grenades. When the last one has gone off it is over (the man is gone); with no
//   grenades there is no HUD, no crosshair and no aiming. Triggering it just adds grenades.
// * The engine fires `grenade_launcher` events ({ phase: "fire" | "miss" | "destroyed" (owner = the effect of the vehicle) }).
//
// He is only out while you aim (right button held), leaning out of the car's LEFT window with the launcher over the roof; otherwise he is in the car.
//
// How it is drawn: the man (the poses, head and launcher - three meshes, the poses swapped by the launcher's pitch) is carried by the car through
// the game's own prop movement (setMeshVelocity at the car's velocity, see police-van-prop.js): every frame his meshes are put where the car is
// at the game's last tick + their offset, which is how the game draws the car itself, so he does not glide against it. The grenades are
// flown by the page along a parabola and drawn as the game draws the cars: one game tick (game.displayLagMs()) behind, so the muzzle flash, the
// grenade and the explosion are shown that much after the shot and line up with the car and the other vehicles.

import { playerPose } from "../track.js";
import { loadLos } from "../los.js";
import { sounds } from "../sound.js";
import { GrenadeMan, loadHead, HEAD_WIDTH, GRENADE, GRENADE_PAL, PITCHES } from "./grenade-launcher-model.js";
import { setCockpitHidden } from "./first-person.js";
import { rand, clamp, setProp as set, heightAt, spawnFx, dropFx, emitPuff, updatePuffs, placeFlame, explode, stepExplosion, HIT_PAD } from "./rocket-fx.js";

const ID = "grenade_launcher";
const D2R = Math.PI / 180;

const START_AMMO = 3;
const MUZZLE_SPEED = 4200;                      // units/s, relative to the car (the car's top speed is 3600)
const GRAVITY = 1500;                           // units/s^2
const FUSE_S = 6;
const RELOAD_MS = 900;
const SPLASH_R = 380, SPLASH_UP = 260;          // vehicles this close to a blast (on the ground, and not higher than this) are destroyed too
const TARGET_H = 45, HIT_H = 110;               // a vehicle's middle above the ground; how far above / below it a grenade still hits it
const GROUND_PAD = 8;
const GRENADE_SCALE = 12;
const EL_MIN = PITCHES[0], EL_MAX = PITCHES[PITCHES.length - 1];
const AZ_DEFAULT = 90 * D2R, EL_DEFAULT = 15 * D2R;   // azimuth from the car's nose, clockwise (90 = straight out of the right side)
const AZ_TURN = 3.5, EL_TURN = 2.6;             // rad/s: how fast the man swings the launcher to a key-made aim (the mouse's is at once)
const KEY_RATE = 1.5;                           // rad/s with the keys
const MOUSE_SENS = 0.0032;                      // rad per pixel of mouse movement
// The aiming camera: behind the man (CAM_BACK along the launcher, CAM_UP above his hips), looking the way the launcher points.
const CAM_BACK = 380, CAM_UP = 230, CAM_LOOK = 3000, CAM_GROUND = 70;
const EYE_FWD = 14;                             // First Person: the camera is this far in front of his eyes, along the aim
const TICK_MS = 1000 / 12;                      // one game tick
const QUICK_MS = 900;                           // the keys (A D W S, F) bring him out for this long, without the right button
// He leans out of the LEFT window of the car (and points the launcher over the car's roof, to the right): his hips are SEAT_F in front of the
// car's middle, SEAT_LEFT to its left and at `hip` over the car's origin.
const SEAT_F = 22;
const SEAT = { car: { left: 52, hip: 58 }, electric: { left: 56, hip: 76 }, bus: { left: 80, hip: 128 } };
const KICK_MS = 260;                            // the recoil
const POOL = 4;                                 // grenades in the air at once
const PUFFS = 16;
const TRAIL_MS = 45;
const END_DELAY_MS = 700;                       // after the last grenade, before he ducks in
const KEEP_MS = 60000;                          // the effect's clock is held at this much time left for as long as it has grenades
const FIRE_KEYS = ["KeyF"];
const AIM_KEYS = ["KeyA", "KeyD", "KeyW", "KeyS"];

let loading = null;                             // { head, error } - shared by every activation
function ensureAssets() {
  if (loading) return loading;
  loading = { head: null, error: null };
  loadHead(HEAD_WIDTH).then((h) => { loading.head = h; }, (e) => { loading.error = e; console.warn("[chaos] grenade man head:", e); });
  return loading;
}

const emit = (ctx, phase, extra = {}) => ctx.engine.dispatchEvent(new CustomEvent(ID, { detail: { phase, ...extra } }));
const lagS = (ctx) => ctx.game.displayLagMs() / 1000;
const stageEl = () => document.getElementById("stage") || document.body;

// -- input ---------------------------------------------------------------------------------------------------------------------------
/**
 * The mouse (over the game) and the keys; collected here, read by tick(). Aiming is on while the RIGHT button is held down over the game: the
 * mouse is captured then (pointer lock, so it can turn the launcher all the way round; where that is refused the pointer's movement is used as
 * it is) and the left button fires. inp.dx / dy = the mouse movement since the last frame. The game's own right-click menu is kept from
 * opening for as long as the effect runs.
 */
function attachInput(ctx) {
  const inp = { aiming: false, left: false, dx: 0, dy: 0, moved: 0, aimMs: 0, warned: false, keys: new Set(), fire: 0, quick: 0, off: [], cross: makeCrosshair() };
  const stage = stageEl();
  const lock = () => { try { const r = stage.requestPointerLock?.(); r?.catch?.(() => {}); } catch (e) { /* not allowed: the pointer moves as it is */ } };
  const unlock = () => { try { if (document.pointerLockElement) document.exitPointerLock(); } catch (e) { /* not locked */ } };
  // (capture listeners on the window: they see every event before the game's player can stop it; nothing depends on the event's target)
  const on = (target, type, fn) => { target.addEventListener(type, fn, true); inp.off.push(() => target.removeEventListener(type, fn, true)); };
  const typing = (e) => e.target instanceof Element && !!e.target.closest("input, textarea, select, [contenteditable]");
  const over = (e) => { const r = stage.getBoundingClientRect(); return r.width > 0 && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; };
  const setAiming = (v) => {
    if (inp.aiming === v) return;
    inp.aiming = v;
    inp.dx = inp.dy = 0;
    inp.moved = 0; inp.aimMs = 0; inp.warned = false;
    inp.cross.style.display = v ? "block" : "none";
    stage.classList.toggle("gl-aiming", v);
    if (v) lock(); else unlock();
    ctx.log?.(v ? "aiming" : "not aiming");
  };
  // The buttons held (e.buttons: bit 1 = left, bit 2 = right) are read from every mouse / pointer event, so nothing depends on which event
  // the browser sends for a second button pressed while the first is down (it may be no mousedown at all), and the state can't get stuck.
  // Right held with the pointer over the game = aiming; the left button going down while aiming = a shot (once per press).
  const sync = (e) => {
    const aim = (e.buttons & 2) !== 0 && (inp.aiming || over(e));      // (once aiming, the pointer may be anywhere: it is locked)
    setAiming(aim);
    const left = (e.buttons & 1) !== 0;
    if (left && !inp.left && inp.aiming) inp.fire++;
    inp.left = left;
  };
  // The movement: from the mouse events (movementX / Y, which also work while the pointer is locked), or from the pointer events if the
  // browser sends no mouse events while a button is held, or - if it gives no movement at all - from the pointer's own position.
  const move = (e) => {
    let mx = e.movementX || 0, my = e.movementY || 0;
    if (!mx && !my && inp.px != null) { mx = e.clientX - inp.px; my = e.clientY - inp.py; }
    inp.px = e.clientX; inp.py = e.clientY;
    if (inp.aiming && (mx || my)) { inp.dx += mx; inp.dy += my; inp.moved++; }
  };
  on(window, "mousemove", (e) => { inp.mouseAt = e.timeStamp; sync(e); move(e); });
  on(window, "pointermove", (e) => { sync(e); if (e.timeStamp - (inp.mouseAt ?? -1e9) > 100) move(e); else { inp.px = e.clientX; inp.py = e.clientY; } });
  on(document, "pointerlockchange", () => ctx.log?.(document.pointerLockElement ? "pointer locked" : "pointer released"));
  on(document, "pointerlockerror", () => ctx.log?.("pointer lock refused: the pointer moves as it is"));
  on(window, "mouseup", sync);
  on(window, "pointerup", sync);
  on(window, "pointerdown", sync);
  on(window, "mousedown", (e) => { sync(e); if (e.button === 2 && over(e)) e.preventDefault(); });
  on(window, "contextmenu", (e) => { if (over(e)) { e.preventDefault(); e.stopImmediatePropagation(); } });
  on(window, "keydown", (e) => {
    if (typing(e) || e.ctrlKey || e.altKey || e.metaKey) return;
    if (AIM_KEYS.includes(e.code)) { inp.keys.add(e.code); inp.quick = QUICK_MS; }
    else if (FIRE_KEYS.includes(e.code) && !e.repeat) { inp.fire++; inp.quick = QUICK_MS; }
  });
  on(window, "keyup", (e) => { inp.keys.delete(e.code); });
  on(window, "blur", () => { inp.keys.clear(); setAiming(false); });
  inp.off.push(() => { setAiming(false); inp.cross.remove(); });
  return inp;
}

/**
 * The crosshair: in the middle of the game's picture (the camera looks along the launcher), shown while aiming. It is in the stage, not
 * the page, so it is there in fullscreen too (only the stage is shown then), and centred by CSS so it follows the stage's size.
 */
function makeCrosshair() {
  const el = document.createElement("div");
  Object.assign(el.style, { position: "absolute", left: "50%", top: "50%", width: "0", height: "0", display: "none", zIndex: "7", pointerEvents: "none" });
  el.innerHTML = `<svg viewBox="-24 -24 48 48" width="48" height="48" style="position:absolute;left:-24px;top:-24px;overflow:visible"
    fill="none" stroke="#ff2a2a" stroke-width="2.2" stroke-linecap="round">
    <circle r="13" stroke-opacity=".9"/><path d="M0 -22V-7M0 7V22M-22 0H-7M7 0H22"/><circle r="1.6" fill="#ff2a2a" stroke="none"/></svg>`;
  (document.getElementById("stage") || document.body).appendChild(el);
  return el;
}

// -- the heads-up display ------------------------------------------------------------------------------------------------------------
// A grenade launcher icon, the number of grenades next to it, and "[right click]" small below. (The stage is a size container: cqw = 1% of its width.)
const HUD_STYLE = `
.gl-hud { position: absolute; right: 2%; bottom: 4%; z-index: 6; pointer-events: none; user-select: none; display: flex; flex-direction: column;
  align-items: center; gap: .15em; padding: .5em .8em .4em; color: #f4f4f4; background: rgba(8, 10, 12, .55); border-radius: .5em;
  font: 600 max(11px, 1.5cqw)/1 system-ui, sans-serif; text-shadow: 0 1px 2px rgba(0,0,0,.8); }
.gl-hud .gl-row { display: flex; align-items: center; gap: .55em; }
.gl-hud svg { width: 4.4em; height: auto; fill: currentColor; transition: opacity .15s; }
.gl-hud .gl-n { font-size: 2em; font-weight: 800; min-width: .6em; text-align: left; }
.gl-hud .gl-key { font-size: .62em; font-weight: 500; letter-spacing: .04em; opacity: .7; }
.gl-aiming, .gl-aiming ruffle-player { cursor: none !important; }`;

const LAUNCHER_ICON = `<svg viewBox="0 0 64 28">
  <polygon points="1,11 8,9.5 20,9.5 20,16.5 8,18.5 1,20"/>
  <rect x="18" y="8" width="10" height="10" rx="2"/>
  <rect x="24" y="5" width="14" height="16" rx="4"/>
  <rect x="36" y="9" width="26" height="6" rx="2"/>
  <rect x="58" y="7" width="4.5" height="10" rx="1"/>
  <polygon points="20,18 25.5,18 23.5,27 18.5,27"/>
  <rect x="44" y="14.5" width="3.5" height="9" rx="1"/>
  <rect x="53" y="5.5" width="2" height="4"/></svg>`;

function makeHud(ctx) {
  const stage = stageEl();
  const style = document.createElement("style");
  style.textContent = HUD_STYLE;
  document.head.appendChild(style);
  const el = document.createElement("div");
  el.className = "gl-hud";
  el.innerHTML = `<div class="gl-row">${LAUNCHER_ICON}<span class="gl-n"></span></div><div class="gl-key">[right click]</div>`;
  stage.appendChild(el);
  return { el, style, icon: el.querySelector("svg"), n: el.querySelector(".gl-n"), key: "" };
}

function updateHud(ctx) {
  const { state } = ctx, h = state.hud;
  if (!h) return;
  const show = state.ammo > 0 ? "" : "none";                // no grenades, no HUD
  if (h.el.style.display !== show) h.el.style.display = show;
  if (show) return;
  const key = `${state.ammo},${state.cool > 0 ? 1 : 0}`;
  if (key === h.key) return;
  h.key = key;
  h.n.textContent = String(state.ammo);
  h.icon.style.opacity = state.cool > 0 ? ".4" : "1";      // dimmed while he reloads
}

function dropHud(ctx) {
  const h = ctx.state.hud;
  if (!h) return;
  h.el.remove();
  h.style.remove();
  ctx.state.hud = null;
}

// -- the man -------------------------------------------------------------------------------------------------------------------------
const running = (ctx, id) => ctx.engine.active.some((a) => a.effect.id === id);
const seatOf = (ctx) => (running(ctx, "double_decker_bus") ? SEAT.bus : running(ctx, "electric_vehicle") ? SEAT.electric : SEAT.car);

/** The car's frame: unit vectors forward and to its right, and where its hips-seat is on the roof. */
function carFrame(ctx, p) {
  const hl = Math.hypot(p.hx, p.hz) || 1;
  const fx = p.hx / hl, fz = p.hz / hl;
  const y = ctx.bridge.num(ctx.game.player("currState.loc.y"), NaN);
  return { fx, fz, rx: fz, rz: -fx, y: Number.isFinite(y) ? y : heightAt(ctx, p.x, p.z) };
}

/** Is the man shown now? Not while the car is being put back on the track, is blown up or turned over, nor from inside the cockpit (First Person). */
function manShown(ctx, out) {
  return !out && !ctx.state.wreckedNow && ctx.bridge.num("chaosmod.CarPhysics::player.over", 0) <= 0;
}

/** Puts the man on the car, aimed at (state.az, state.el); his meshes are moved with the car by the game. */
function placeMan(ctx, p, dt) {
  const { state } = ctx;
  const f = carFrame(ctx, p);
  const az = state.az, el = state.el;
  const dx = f.fx * Math.cos(az) + f.rx * Math.sin(az), dz = f.fz * Math.cos(az) + f.rz * Math.sin(az);
  const yaw = Math.atan2(-dx, -dz);
  const kick = state.kickMs > 0 ? state.kickMs / KICK_MS : 0;
  const seat = seatOf(ctx);
  // (the car's left is -right)
  state.man.place(p.x + f.fx * SEAT_F - f.rx * seat.left, f.y + seat.hip, p.z + f.fz * SEAT_F - f.rz * seat.left, yaw, el, kick * kick);
  state.man.drive(p.vx * 12, p.vz * 12);
}

// -- the camera --------------------------------------------------------------------------------------------------------------------------
/**
 * The car's position and heading as the game DRAWS it this frame: between its last two ticks, as far into the next tick as the clock says
 * (the SWF's smoothFrame: a = (getTimer() - preticktime) / tick time). The page only sees the car's pose at the last tick, which steps 12 times
 * a second; a camera put there would jerk against the smoothly drawn car. The page has no getTimer, so `a` comes from the page's own clock
 * and the moment preticktime changes (seen up to a frame late, so the least offset seen is the true one). Without preticktime: the tick's pose.
 */
function drawnPose(ctx, p) {
  const { state, bridge, game } = ctx;
  const now = performance.now();
  const pt = bridge.num(game.client("preticktime"), NaN);
  let s = state.sm;
  if (!s) s = state.sm = { pt: NaN, off: Infinity, prev: p, cur: p };
  if (!Number.isFinite(pt) || !game.getPhysics("smooth")) { s.prev = s.cur = p; return p; }
  s.off += 0.02;                                           // (lets the estimate follow a clock drift)
  if (pt !== s.pt) {
    s.off = Math.min(s.off, now - pt);
    s.prev = Number.isFinite(s.pt) ? s.cur : p;
    s.cur = p;
    s.pt = pt;
    if (Math.hypot(s.cur.x - s.prev.x, s.cur.z - s.prev.z) > 1500) s.prev = s.cur;     // the car was put somewhere else
  }
  const a = game.isPaused() ? 1 : clamp((now - s.off - pt) / TICK_MS, 0, 1);
  const lerp = (u, v) => u + (v - u) * a;
  return { x: lerp(s.prev.x, s.cur.x), z: lerp(s.prev.z, s.cur.z), hx: lerp(s.prev.hx, s.cur.hx), hz: lerp(s.prev.hz, s.cur.hz) };
}

/** The aim as a unit vector { x, y, z } in the world, for the car's heading (fx, fz) and right (rx, rz). */
function aimVector(state, f) {
  const cp = Math.cos(state.el);
  return { x: (f.fx * Math.cos(state.az) + f.rx * Math.sin(state.az)) * cp, y: Math.sin(state.el), z: (f.fz * Math.cos(state.az) + f.rz * Math.sin(state.az)) * cp };
}

/** While aiming: the camera stands behind the man and looks the way the launcher points; the crosshair is in the middle of the picture. */
function aimCamera(ctx, d) {
  const { game, state } = ctx;
  const f = carFrame(ctx, d);
  const seat = seatOf(ctx);
  const v = aimVector(state, f);
  const hx = d.x + f.fx * SEAT_F - f.rx * seat.left, hz = d.z + f.fz * SEAT_F - f.rz * seat.left, hy = f.y + seat.hip;
  let cam;
  if (running(ctx, "first_person")) {                     // First Person: through his eyes (his head is hidden, the launcher is in front of him)
    const e = state.man.eye(Math.atan2(-v.x, -v.z), state.el);
    cam = { x: hx + e.x + v.x * EYE_FWD, y: hy + e.y + v.y * EYE_FWD, z: hz + e.z + v.z * EYE_FWD };
  } else {
    cam = { x: hx - v.x * CAM_BACK, y: hy + CAM_UP - v.y * CAM_BACK, z: hz - v.z * CAM_BACK };
    cam.y = Math.max(cam.y, heightAt(ctx, cam.x, cam.z) + CAM_GROUND);
  }
  game.setFreeCamera(cam, { x: cam.x + v.x * CAM_LOOK, y: cam.y + v.y * CAM_LOOK, z: cam.z + v.z * CAM_LOOK });
  state.camOn = true;
}

function releaseCamera(ctx) {
  if (!ctx.state.camOn) return;
  ctx.state.camOn = false;
  ctx.game.releaseFreeCamera();                           // the chase camera carries on from where it was, at once
}

// -- the grenades --------------------------------------------------------------------------------------------------------------------
function makeGrenades(ctx) {
  const { game, state } = ctx;
  state.pool = [];
  for (let i = 0; i < POOL; i++) {
    const n = game.spawnProp(GRENADE.verts, GRENADE.tris, GRENADE_PAL);
    if (n < 0) return false;
    game.setMeshVelocity(1, n, 0, 0);            // (a prop number the game has used before may still have a velocity)
    set(ctx, n, "scale", GRENADE_SCALE);
    set(ctx, n, "visible", false);
    state.pool.push({ n, live: false });
  }
  return true;
}

/** Where grenade `g` is `t` seconds after it left the muzzle. */
function spot(g, t) {
  return { x: g.x0 + g.vx * t, y: g.y0 + g.vy * t - 0.5 * GRAVITY * t * t, z: g.z0 + g.vz * t };
}

function fire(ctx, p) {
  const { state, game } = ctx;
  const g = state.pool.find((q) => !q.live);
  if (!g) return false;
  const m = state.man.muzzle;
  Object.assign(g, {
    live: true, shown: false, hit: null, t: 0, trail: 0, prevT: 0,
    x0: m.x, y0: m.y, z0: m.z,
    vx: p.vx * 12 + m.dx * MUZZLE_SPEED, vy: m.dy * MUZZLE_SPEED, vz: p.vz * 12 + m.dz * MUZZLE_SPEED,
    dir: { x: m.dx, y: m.dy, z: m.dz },
  });
  state.ammo--;
  state.cool = RELOAD_MS;
  state.kickMs = KICK_MS;
  state.endMs = 0;
  state.input.quick = Math.max(state.input.quick, 500);          // he stays out for the recoil
  sounds.play("rpg_fire", { gain: 0.75, rate: 1.4 });
  ctx.log?.(`fired, ${state.ammo} left`);
  emit(ctx, "fire", { left: state.ammo });
  return true;
}

/** The muzzle flash and smoke, shown when the grenade is (the picture is a tick behind the physics). */
function muzzleBlast(ctx, g) {
  const { state } = ctx;
  const yaw = Math.atan2(-g.dir.x, -g.dir.z), pitch = Math.asin(clamp(g.dir.y, -1, 1));
  // the flame trails along +z: turned round it points the way the barrel does
  placeFlame(ctx, state.fx.flash, g.x0, g.y0, g.z0, yaw + Math.PI, -pitch, 0.75);
  state.flashMs = 90;
  for (let i = 0; i < 5; i++) {
    const s = 25 + i * 22;
    emitPuff(ctx, g.x0 + g.dir.x * s + rand(-10, 10), g.y0 + g.dir.y * s + rand(-6, 10), g.z0 + g.dir.z * s + rand(-10, 10), 22 + i * 5, 700 + i * 120, 14, 1.8);
  }
}

/** Does the grenade's path a -> b run through a registered vehicle (its position interpolated since the last frame) or the wall? */
function sweep(ctx, a, b, targets, tprev) {
  const { state } = ctx;
  const len = Math.hypot(b.x - a.x, b.z - a.z, b.y - a.y);
  const steps = Math.max(1, Math.ceil(len / 30));
  for (let i = 1; i <= steps; i++) {
    const k = i / steps;
    const rx = a.x + (b.x - a.x) * k, ry = a.y + (b.y - a.y) * k, rz = a.z + (b.z - a.z) * k;
    for (const t of targets) {
      const q = tprev.get(t.key) || t;
      const tx = q.x + (t.x - q.x) * k, tz = q.z + (t.z - q.z) * k;
      const th = Math.hypot(t.hx, t.hz) || 1, tax = t.hx / th, taz = t.hz / th;
      const al = (rx - tx) * tax + (rz - tz) * taz, la = -(rx - tx) * taz + (rz - tz) * tax;
      if (Math.abs(al) < t.halfLen + HIT_PAD && Math.abs(la) < t.halfWid + HIT_PAD && Math.abs(ry - (heightAt(ctx, tx, tz) + TARGET_H)) < HIT_H) {
        return { x: rx, y: ry, z: rz, target: t };
      }
    }
    const ground = heightAt(ctx, rx, rz);
    if (ry < ground + GROUND_PAD) return { x: rx, y: Math.max(ry, ground + GROUND_PAD), z: rz, target: null };
  }
  const los = state.los;
  if (los && !los.clear(a.x, a.y, a.z, b.x, b.y, b.z, true)) return { x: b.x, y: b.y, z: b.z, target: null };   // a wall
  return null;
}

/** Sets off grenade `g` at its spot: the fireball and the sound (rocket-fx.js, as for a rocket, but never for your car), the vehicles. */
function detonate(ctx, g, p, near) {
  const { state } = ctx;
  const h = g.hit;
  state.rocket = { n: g.n, flames: [] };                       // (what explode() puts away; a grenade is not a rocket in flight, there is no other)
  const dead = new Set(h.target ? [h.target.key] : []);
  explode(ctx, h.x, h.y, h.z, p, true, h.target, { event: ID });
  // the blast takes other vehicles close to it (the list was made before: hit() may remove them)
  for (const t of near) {
    if (dead.has(t.key) || Math.hypot(t.x - h.x, t.z - h.z) > SPLASH_R + t.halfLen * 0.4 || Math.abs(heightAt(ctx, t.x, t.z) + TARGET_H - h.y) > SPLASH_UP) continue;
    dead.add(t.key);
    emit(ctx, "destroyed", { owner: t.owner, splash: true });
    t.hit();
  }
  g.live = false;
}

function stepGrenades(ctx, dt, p) {
  const { state } = ctx;
  const lag = lagS(ctx);
  const live = state.pool.filter((g) => g.live);
  if (!live.length) { state.tprev = null; return; }
  const targets = ctx.engine.targets.all();
  const tprev = state.tprev || new Map();
  for (const g of live) {
    g.t += dt / 1000;
    if (!g.hit) {
      const a = spot(g, g.prevT), b = spot(g, g.t);
      g.prevT = g.t;
      const h = sweep(ctx, a, b, targets, tprev);
      if (h) { g.hit = { ...h, t: g.t }; }
      else if (g.t > FUSE_S) g.hit = { x: b.x, y: b.y, z: b.z, target: null, t: g.t };
    }
    // what is drawn: the grenade as it was `lag` ago; it is not shown before it has left the muzzle (in that picture), and stays where it hit
    const td = Math.min(g.hit ? g.hit.t : Infinity, g.t - lag);
    if (td < 0) continue;
    if (!g.shown) {
      g.shown = true;
      set(ctx, g.n, "visible", true);
      muzzleBlast(ctx, g);
    }
    const s = spot(g, td);
    set(ctx, g.n, "x", s.x); set(ctx, g.n, "y", s.y); set(ctx, g.n, "z", s.z);
    set(ctx, g.n, "rotationY", g.t * 400);
    g.trail += dt;
    if (g.trail >= TRAIL_MS) { g.trail = 0; emitPuff(ctx, s.x, s.y, s.z, 14, 800, 5, 1.6); }
    if (g.hit && g.t >= g.hit.t + lag) { set(ctx, g.n, "visible", false); detonate(ctx, g, p, targets); }
  }
  state.tprev = new Map(targets.map((t) => [t.key, { x: t.x, z: t.z }]));
}

// -- the aim ---------------------------------------------------------------------------------------------------------------------------
function stepAim(ctx, dt) {
  const { state } = ctx, inp = state.input;
  const ds = dt / 1000;
  if (inp.aiming) {
    inp.aimMs += dt;
    if (!inp.warned && inp.aimMs > 1500 && !inp.moved) { inp.warned = true; ctx.log?.("aiming, but no mouse movement has been received"); }
  }
  // the mouse (while aiming): right = clockwise (round to the right), up = up; the keys too, any time. The azimuth is not limited: all round the car.
  state.azWant += inp.dx * MOUSE_SENS;
  state.elWant -= inp.dy * MOUSE_SENS;
  inp.dx = inp.dy = 0;
  const k = KEY_RATE * ds;
  if (inp.keys.has("KeyA")) state.azWant -= k;
  if (inp.keys.has("KeyD")) state.azWant += k;
  if (inp.keys.has("KeyW")) state.elWant += k;
  if (inp.keys.has("KeyS")) state.elWant -= k;
  state.elWant = clamp(state.elWant, EL_MIN, EL_MAX);
  if (inp.aiming) {                                  // (the camera is on the launcher: no lag between the mouse and the crosshair)
    state.az = state.azWant; state.el = state.elWant;
  } else {
    state.az += clamp(state.azWant - state.az, -AZ_TURN * ds, AZ_TURN * ds);
    state.el += clamp(state.elWant - state.el, -EL_TURN * ds, EL_TURN * ds);
  }
}

/** May the aiming camera take over the view? Not while a cutscene (Monument, NOS Nitro, Flying american junk) has it. (First Person it does take over: see aimCamera.) */
const cameraFree = (ctx) => !ctx.engine.active.some((a) => a.effect.exclusive === "cutscene");

export default {
  id: ID,
  name: "Grenade launcher",
  duration: 60,              // (only a starting value: tick() holds the clock while there are grenades)
  stack: "extend",           // triggered again while it runs: START_AMMO more grenades (extend() below)

  start(ctx) {
    const { state, game, bridge } = ctx;
    state.phase = "loading";            // loading -> ready -> (done: ducking in)
    state.ammo = START_AMMO;
    state.az = state.azWant = AZ_DEFAULT; state.el = state.elWant = EL_DEFAULT;
    state.cool = 0; state.kickMs = 0; state.flashMs = 0; state.endMs = 0;
    state.man = null; state.fx = null; state.pool = []; state.rocket = null; state.explo = null; state.gy = 0; state.tprev = null;
    state.los = null; state.input = null; state.hud = null; state.wreckedNow = false; state.camOn = false; state.cockpitOff = false; state.sm = null;
    ensureAssets();
    loadLos(bridge.num("common.RGameCommon::g_TrackID", 1)).then((l) => { state.los = l || null; });
    sounds.load("rpg_fire");
    sounds.load("rpg_explosion");
    if (!game.isRacing()) { state.phase = "none"; }
  },

  /** Triggered again: more grenades (the engine adds the time). */
  extend(ctx) {
    ctx.state.ammo += START_AMMO;
    ctx.state.endMs = 0;
    ctx.log?.(`${START_AMMO} more grenades: ${ctx.state.ammo}`);
  },

  tick(ctx, dtMs) {
    const { bridge, game, state } = ctx;
    if (state.phase === "none") { ctx.engine.stopEffect(ctx); return; }
    if (!game.isRacing()) return;
    const p = playerPose(ctx);
    const out = bridge.get(game.player("isCarOut")) === true;

    if (state.phase === "loading") {
      if (loading.error) { ctx.log?.("grenade man: " + loading.error.message); ctx.engine.stopEffect(ctx); return; }
      if (!loading.head) return;
      heightAt(ctx, p.x, p.z);
      state.man = new GrenadeMan(ctx, loading.head);
      if (!state.man.ok || !spawnFx(ctx, ["flash"], undefined, PUFFS) || !makeGrenades(ctx)) {
        ctx.log?.("grenade launcher meshes failed: " + game.getPhysics("lastError"));
        ctx.engine.stopEffect(ctx);
        return;
      }
      state.input = attachInput(ctx);
      state.hud = makeHud(ctx);
      state.phase = "ready";
    }

    // your car blown up by another effect (a rocket, a mine): he is gone with it
    state.wreckedNow = ctx.engine.active.some((a) => a.ctx !== ctx && a.ctx.state.wreck);
    const live = state.pool.some((g) => g.live) || !!state.explo;

    updatePuffs(ctx, dtMs);
    stepExplosion(ctx, dtMs);
    if (state.flashMs > 0) { state.flashMs -= dtMs; if (state.flashMs <= 0) set(ctx, state.fx.flash, "visible", false); }
    state.cool = Math.max(0, state.cool - dtMs);
    state.kickMs = Math.max(0, state.kickMs - dtMs);

    stepAim(ctx, dtMs);
    // he is out of the window only while you aim (the right button held), and a moment after a shot or a key press
    const inp = state.input;
    inp.quick = Math.max(0, inp.quick - dtMs);
    const shown = manShown(ctx, out) && ((inp.aiming && state.ammo > 0) || inp.quick > 0);
    const firstPerson = running(ctx, "first_person");
    // (no grenades: no crosshair, and no HUD; in First Person the view is his eyes and there is no crosshair either)
    const cross = inp.aiming && state.ammo > 0 && !firstPerson ? "block" : "none";
    state.man.headHidden = firstPerson && inp.aiming && cameraFree(ctx);
    if (inp.cross.style.display !== cross) inp.cross.style.display = cross;
    const wantFire = state.input.fire > 0;
    state.input.fire = 0;
    if (shown && state.phase === "ready") {
      placeMan(ctx, p, dtMs);
      if (wantFire && state.ammo > 0 && state.cool <= 0) fire(ctx, p);
    } else if (state.man.visible) {
      state.man.hide();
    }
    // the camera is behind the launcher for as long as you aim, and the chase camera is back the moment you let go
    const drawn = drawnPose(ctx, p);                     // (every frame: it has to see every tick)
    if (inp.aiming && shown && cameraFree(ctx)) aimCamera(ctx, drawn);
    else releaseCamera(ctx);
    // First Person's dashboard picture is over the game: it is hidden while the camera is his eyes (and back when you let go)
    const noCockpit = state.camOn && firstPerson;
    if (noCockpit || state.cockpitOff) setCockpitHidden(noCockpit);        // (every frame while it is hidden: First Person may have been restarted)
    state.cockpitOff = noCockpit;
    stepGrenades(ctx, dtMs, p);

    // the effect has no time limit: it lasts while there are grenades left (and until the last one has gone off), then it is over (below)
    if (state.ammo > 0 || state.pool.some((g) => g.live) || state.explo) { ctx.durationMs = ctx.elapsedMs + KEEP_MS; ctx.remainingMs = KEEP_MS; }
    // out of grenades: he ducks in and the effect is over
    if (state.ammo <= 0 && !live && !state.pool.some((g) => g.live)) {
      state.endMs += dtMs;
      if (state.endMs >= END_DELAY_MS) { ctx.engine.stopEffect(ctx); return; }
    }
    updateHud(ctx);
  },

  stop(ctx) {
    const { game, state } = ctx;
    releaseCamera(ctx);
    if (state.cockpitOff) { state.cockpitOff = false; setCockpitHidden(false); }
    for (const off of state.input?.off || []) off();
    state.input = null;
    dropHud(ctx);
    for (const n of state.man?.propNumbers || []) { game.setMeshVelocity(1, n, 0, 0); game.dropProp(n); }
    for (const g of state.pool || []) game.dropProp(g.n);
    dropFx(ctx);
    state.man = null; state.pool = []; state.rocket = null;
  },
};
