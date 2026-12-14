// The air defence interface of the "Flying american junk" effect (cheapest-american-drone.js): a full-screen canvas that replaces the
// picture while the player sits in the Flakpanzer. It is a small simulation of its own, in metres (the game world isn't involved):
//
//   * Main view: a night-vision camera on the turret (10 degrees wide). The target is a black, slightly blurred silhouette of a Northrop
//     Grumman X-47B flying wing (a real 3D shape, drawn through the camera) against a bright, grainy sky, with hills on the horizon and
//     clouds to see the camera turn. Reticle, bearing ribbon, elevation ladder, range / reload read-outs.
//   * Radar (bottom left): north up, rings every km, a sweep, only 3 blips (the target and 2 other contacts), each one symbol that
//     is also its height against where the camera is looking now: triangle up = HIGHER, triangle down = LOWER, diamond = about level;
//     the target has a velocity tick. The camera's field of view is a cone from the middle.
//   * The target flies in a straight line at a constant speed (random heading, speed and height): it starts at the edge of the radar, away from
//     where the camera looks, passes the gun at 0.9-1.4 km and flies off the other side; if it is not down by then, the interface just closes (and the effect reports the miss).
//   * Aim with the mouse (pointer lock after the first click; the arrow keys / WASD work too), fire with the left button, zoom with the wheel (0.2x-3x, 1x = normal; the lock-on only works from there up; the right button jumps between 1x and 3x): one 35 mm round
//     every COOLDOWN_MS at most (hold the button to keep firing). The rounds are real projectiles (muzzle speed, gravity, flight time):
//     alternating barrels, a little spread, every round a tracer that stays visible as a bright streak. A round hits when it passes
//     through the target's (generous: proximity fuze) volume. Each shot has a recoil: the picture kicks up, shakes and punches in a little.
//   * It takes HITS_MIN..HITS_MAX hits (random) to destroy it: smoke from the first, thick smoke from the third; the last hit gives the
//     fireball and debris, then the picture fades out. The lock-on tone (flak_pre_lock.wav) plays for the LOCK_S before stage 2 (locked on:
//     red square, fire-control line, flak_stage2.wav loop under the ambience). If it gets away (TIME_LIMIT_S, or beyond MAX_RANGE) the
//     interface closes (the effect then reports the miss).
//
// new SpaagInterface({ stage, sounds, shots: ["flak_shot_1.wav", ...], onDone(hit) }).start() ... .destroy()

const D2R = Math.PI / 180;
const TAU = Math.PI * 2;

// -- tunables ------------------------------------------------------------------------------------------------------------------------
const FOV_H = 10 * D2R;            // the night-vision camera's horizontal field of view
const CAM_H = 3.2;                 // m above the ground
const MUZZLE_SPEED = 1050;         // m/s (35 mm Oerlikon KDA)
const GRAVITY = 9.81;
const SHELL_LIFE_S = 6.5;          // the rounds self-destruct after this
const COOLDOWN_MS = 250;
const TRACER_EVERY = 1;          // every round is a tracer (drawn by drawShells: one tapered gradient ribbon + one glow ribbon each, no shadowBlur)
const SPREAD = 0.0011;             // rad (1 sigma)
const BARREL_X = 1.15, BARREL_Y = -0.3;   // the guns, sideways / up from the camera; they fire alternately
const HIT_AXES = [10, 3.6, 7];     // m: half-width, half-height, half-length of the volume a round must pass through (the X-47B is 18.9 m wide, 11.6 m long; plus the fuze)
const ZOOM_MIN = 0.2;               // the widest view (5x wider than FOV_H: about 47 degrees); zoom 1 = FOV_H = the "normal" zoom
const ZOOM_MAX = 3;                 // the narrowest view (wheel; the right button jumps between normal and this)
const ZOOM_NORMAL = 1;              // the lock-on and the radar contacts the camera "finds" only work at this zoom or more: zoomed out below it the camera only looks around
const ZOOM_STEP = 1.35;              // per wheel notch
const ZOOM_TAU_S = 0.14;            // the zoom moves to its target this fast (time constant)
const TURN_GAIN = 0.65, TURN_FULL = 0.2;   // the turret's turning sound: loudness, and the turn rate (rad/s) at which it is at its loudest
const SENS = 0.00016;              // rad per pixel of mouse movement at the normal zoom (was 0.00042: a 360 was under 8 screen widths of mouse travel)
const KEY_RATE = 0.25;             // rad/s with the arrow keys at the normal zoom
const PITCH_MIN = -4 * D2R, PITCH_MAX = 82 * D2R;
const RADAR_RANGE = 6000;          // m at the edge of the radar
const MAX_RANGE = 6300;            // the target is lost beyond this (it starts at the edge of the radar and leaves the same way)
const TIME_LIMIT_S = 230;          // ... or after this long
const PASS_MIN = 1100, PASS_MAX = 1800;    // m: how close it flies past the gun
const SPEED_MIN = 70, SPEED_MAX = 95;     // m/s
const DECOY_COUNT = 2;             // other radar contacts (so the scope shows 3 blips with the drone) the player has to tell from the drone
const DECOY_LOOKALIKES = 1;        // ... of which this many fly like the drone, only a little smaller / fainter
const BLIP_LIFE_S = 1.1;           // a contact is only shown this long after the sweep passed it (the sweep takes SWEEP_S), brightest at first
const BLIP_TAU_S = 0.4;
const REAL_BOOST = 1.35;           // the real drone's blip is this much brighter than the same fade (capped at full), so it holds full brightness a little longer
const FOUND_FADE_S = 0.3;          // a contact the camera has looked at (so it is not the drone) fades out this fast and is gone for good
const DECOY_DIM = 0.85;           // ... and the other contacts are dimmed by this
const blipFade = (s) => (s >= BLIP_LIFE_S ? 0 : Math.exp(-s / BLIP_TAU_S) * (1 - s / BLIP_LIFE_S));
const CLUTTER_COUNT = 0;          // radar noise specks (none: the scope is kept clean)
const SWEEP_S = 2.4;               // radar revolution
const RECOIL_ANGLE = 0.0164;       // rad the picture is kicked, at most, in a random direction every shot
const RECOIL_DECAY_S = 0.2;
const SHAKE_PX = 27;
const SHIFT_PX = 8.6;              // how far the camera is shifted (random direction), at 500 px high
const SHAKE_DECAY_S = 0.14;
const WON_MS = 2200, LOST_MS = 2200, FADE_MS = 700;   // (time from the shutdown / the escape until the picture fades out)
const HITS_MIN = 3, HITS_MAX = 6;       // hits to bring the drone down: random in this range
const SMOKE_PER_S = 16;               // smoke puffs a second per hit taken (1 and 2 hits), from the first hit on
const THICK_HITS = 3;                 // from this many hits on the smoke is thick: more, bigger, denser puffs
const THICK_PER_S = 58, THICK_SIZE = 1.7, THICK_ALPHA = 0.66, THICK_LIFE = 1.25;   // (puffs a second; size, opacity and life relative to the thin smoke)
const PRE_LOCK = { name: "flak_pre_lock.wav", gain: 0.9 };    // plays while the drone is being locked on (the LOCK_S before stage 2)
const STAGE2 = { name: "flak_stage2.wav", gain: 0.6, fadeS: 0.35 };   // the loop under stage 2 (locked on), on top of the ambience
const RADAR_SCALE = 1 / 2.3;           // the radar is drawn this much of its original size
const AMBIENCE = { name: "flak_background.wav", gain: 0.55 };   // the loop under the whole interface (chaos/assets/flak_background.wav)
const AUTO_ENGAGE_MS = 10000;      // nobody clicked "engage" by then: the engagement starts anyway (the game is stopped meanwhile)

const GREEN = "#e6e8ea";           // (the HUD's ink: light grey; the name is from when the picture was green)
const RED = "#ff2a2a";
const RETICLE_GAP = 5, RETICLE_LEN = 9;   // the four red lines of the crosshair: px (at 500 high) from the middle, and their length
const PRED_NOISE_BASE = 0.0012, PRED_NOISE_PER_M = 0.0000007;   // rad: the estimate's error (1 sigma) = base + per metre of range (~0.3 deg at 5.6 km)
const PRED_NOISE_TAU_S = 1.4;     // ... wanders with this time constant
const PRED_JITTER = 0.9;        // ... plus this share of it, fresh at every update (only the locked-on line has this error)
const BOX_JITTER_DIV = 20;           // the red square's origin and size jitter like the red line's end (same PRED_HZ updates), this many times less
const TEXT_CELL = 1;                // the text's pixel grid, in screen px at 500 high (u): bigger = blockier text
const LOCK_S = 3;                  // the drone must stay in the camera's view this long before it is marked and the line becomes the fire-control line
const SEARCH_LINE_MAX = 0.4;         // the searching line (where the round would go given how the mouse moves) never gets longer than this share of the screen height
const PRED_HZ = 15;                // the red line to where the round would land is recalculated this often (and held between)
const GRAIN = 0.04;                // strength of the film grain (it was 0.13)
const PIXEL = 2.2;                 // the camera image is drawn this many screen pixels to a camera pixel (the digital look)
const AMBER = "#ffd25a";

const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const gauss = () => { let s = 0; for (let i = 0; i < 4; i++) s += Math.random(); return (s - 2) * 1.7; };
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const wrapPi = (a) => ((a + Math.PI) % TAU + TAU) % TAU - Math.PI;

/** Camera axes for a bearing `yaw` (from north, towards east) and elevation `pitch`. World: x east, y up, z north. */
function basis(yaw, pitch) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch), sy = Math.sin(yaw), cy = Math.cos(yaw);
  return { f: [sy * cp, sp, cy * cp], r: [cy, 0, -sy], u: [-sy * sp, cp, -cy * sp] };
}

// -- the X-47B ------------------------------------------------------------------------------------------------------------------------
// Planform (lateral, forward) of the right half in metres: nose, wing tip leading / trailing edge, the W of the trailing edge, tail point.
const HALF = [[0, 5.8], [9.46, -1.3], [9.46, -2.4], [4.0, -4.6], [2.0, -3.7], [0, -5.8]];
const OUTLINE = [...HALF, ...HALF.slice(1, -1).reverse().map(([x, z]) => [-x, z])];       // all the way round
const BODY = [[0, 5.8], [1.5, 1.0], [1.2, -3.0], [0, -5.8], [-1.2, -3.0], [-1.5, 1.0]];    // the fuselage's outline
/** Triangles of the aircraft in its own space (x right, y up, z forward). */
const X47B = (() => {
  const tris = [];
  const O = [0, 0, -1];
  for (let i = 0; i < OUTLINE.length; i++) {
    const a = OUTLINE[i], b = OUTLINE[(i + 1) % OUTLINE.length];
    tris.push([[O[0], 0, O[2]], [a[0], 0, a[1]], [b[0], 0, b[1]]]);
  }
  const top = [0, 0.85, 0.5], bot = [0, -0.6, 0.5];
  for (let i = 0; i < BODY.length; i++) {
    const a = BODY[i], b = BODY[(i + 1) % BODY.length];
    tris.push([[a[0], 0, a[1]], [b[0], 0, b[1]], top], [[a[0], 0, a[1]], [b[0], 0, b[1]], bot]);
  }
  return tris;
})();

// -- the interface -------------------------------------------------------------------------------------------------------------------
export class SpaagInterface {
  constructor({ stage, sounds, shots = [], onDone = null, horn = null }) {
    this.stage = stage;
    this.sounds = sounds;
    this.shots = shots;
    this.onDone = onDone;
    this.phase = "ready";          // ready (click to engage) -> live -> won | lost -> out
    this.phaseMs = 0;
    this.hit = false;
    this.raf = 0;
    this.last = 0;
    this.time = 0;                 // seconds of engagement
    this.yaw = 0;
    this.pitch = 14 * D2R;
    this.kick = { pitch: 0, yaw: 0, shake: 0, vx: 0, vy: 0 };
    this.cool = 0;                 // ms until the next shot is allowed
    this.held = false;
    this.fired = 0;
    this.lastClip = -1;
    this.shells = [];
    this.debris = [];
    this.puffs = [];
    this.sparks = [];              // impact flashes
    this.embers = [];              // the sparks flying off
    this.fireball = null;
    this.flash = 0;                // screen brightening (muzzle flash, explosion)
    this.keys = new Set();
    this.locked = false;
    this.lockFailed = false;
    this.hintMs = 7000;
    this.glitch = 0;
    this.zoom = ZOOM_MIN;          // the zoom now (ZOOM_MIN .. ZOOM_MAX) and where it is going: it starts at the widest view
    this.zoomTo = ZOOM_MIN;
    this.zoomSoundAt = 0;
    this.turnGain = 0;
    this.lastAim = null;
    this.armedAt = null;
    this.endedAt = null;
    // the red line: how far the target moves during the round's flight (+ error), that flight time, the searching line's angles, whether it has been worked out yet
    this.pred = { disp: null, T: 0, sx: 0, sy: 0, ms: 0, sample: null };
    this.rate = { x: 0, y: 0 };      // how fast the aim turns on screen now (rad/s, right / up), smoothed
    this.lockS = 0;                  // for how long the drone has been in the camera's view without a break (s)
    this.lockOn = false;             // it has been for LOCK_S: the drone is marked with a red square and the line is the fire-control line
    this.lockBox = null;             // the red square (full-res px) while it is drawn
    this.preLock = null;             // the lock-on tone while it plays
    this.stage2 = null;              // the stage 2 loop while it is up (fading in / out with the lock)
    this.stage2Gain = 0;
    this.size = { w: 0, h: 0 };
    this.clouds = Array.from({ length: 46 }, () => ({ az: rand(0, TAU), el: rand(2, 62) * D2R, r: rand(1.2, 5) * D2R, a: rand(0.05, 0.17), st: rand(1.4, 3) }));
    this.hills = Array.from({ length: 5 }, () => ({ k: rand(1.5, 14), ph: rand(0, TAU), a: rand(0.2, 0.7) }));
    this.makeTarget();
    this.decoys = Array.from({ length: DECOY_COUNT }, (_, i) => this.makeDecoy(i < DECOY_LOOKALIKES ? "lookalike" : null, true));
    this.clutter = Array.from({ length: CLUTTER_COUNT }, () => this.makeClutter());
    this.listeners = [];
  }

  // -- set up / tear down ----------------------------------------------------------------------------------------------------------
  start() {
    const c = document.createElement("canvas");
    Object.assign(c.style, {
      position: this.stage === document.body ? "fixed" : "absolute", inset: "0", width: "100%", height: "100%", zIndex: "9",
      background: "#000", cursor: "none", opacity: "0", transition: "opacity .5s ease-out", touchAction: "none",
    });
    this.stage.appendChild(c);
    this.canvas = c;
    this.ctx = c.getContext("2d");
    this.noise = Array.from({ length: 5 }, () => this.makeNoise());
    this.scan = this.makeScanlines();
    const on = (target, type, fn, opt) => { target.addEventListener(type, fn, opt); this.listeners.push([target, type, fn, opt]); };
    on(c, "mousedown", (e) => this.onMouseDown(e));
    on(window, "mouseup", (e) => { if (e.button === 0) this.held = false; });
    on(document, "mousemove", (e) => this.onMouseMove(e));
    on(c, "contextmenu", (e) => e.preventDefault());
    on(c, "wheel", (e) => { e.preventDefault(); if (this.phase === "live" && e.deltaY) this.setZoom(this.zoomTo * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP)); }, { passive: false });
    on(document, "pointerlockchange", () => { this.locked = document.pointerLockElement === c; });
    on(document, "pointerlockerror", () => { this.lockFailed = true; });
    on(window, "keydown", (e) => this.onKey(e, true), true);
    on(window, "keyup", (e) => this.onKey(e, false), true);
    on(window, "blur", () => { this.held = false; this.keys.clear(); });
    requestAnimationFrame(() => { c.style.opacity = "1"; });
    this.ambience = this.sounds.loop(AMBIENCE.name, { gain: AMBIENCE.gain });
    this.turning = this.sounds.loop("flak_turning.wav", { gain: TURN_GAIN });
    this.sounds.load("flak_zoom.wav");
    this.sounds.load(PRE_LOCK.name);
    this.sounds.load(STAGE2.name);
    this.last = performance.now();
    this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.ambience?.stop();
    this.ambience = null;
    this.turning?.stop();
    this.turning = null;
    this.stopPreLock();
    this.stage2?.stop();
    this.stage2 = null;
    for (const [t, type, fn, opt] of this.listeners) t.removeEventListener(type, fn, opt);
    this.listeners = [];
    try { if (document.pointerLockElement === this.canvas) document.exitPointerLock(); } catch (e) { /* not locked */ }
    this.canvas?.remove();
    this.canvas = null;
  }

  // -- input -----------------------------------------------------------------------------------------------------------------------
  onMouseDown(e) {
    if (e.button === 2) {                                  // the right button: all the way in / all the way out
      e.preventDefault();
      if (this.phase === "live") this.setZoom(this.zoomTo > 1.5 || this.zoomTo < ZOOM_NORMAL ? ZOOM_NORMAL : ZOOM_MAX);
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();
    if (!this.locked && !this.lockFailed) {
      try { const p = this.canvas.requestPointerLock(); p?.catch?.(() => { this.lockFailed = true; }); } catch (err) { this.lockFailed = true; }
    }
    if (this.phase === "ready") { this.setPhase("live"); return; }   // the first click engages (and captures the mouse)
    this.held = true;
    this.tryFire();
  }

  onMouseMove(e) {
    if (this.phase !== "live") return;           // (the camera can't be moved before the system is armed)
    if (!this.locked && !this.canvas?.matches(":hover")) return;
    const mx = e.movementX || 0, my = e.movementY || 0;
    // (the aim is slowed down a little as the field of view is narrow)
    this.yaw += mx * SENS / this.zoom;                       // (a zoomed view turns finer: the same on screen)
    this.pitch = clamp(this.pitch - my * SENS / this.zoom, PITCH_MIN, PITCH_MAX);
  }

  onKey(e, down) {
    const k = e.code;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "KeyA", "KeyD", "KeyW", "KeyS"].includes(k)) return;
    if (!down) { this.keys.delete(k); return; }      // (a release still reaches the game: the key may have been held when the interface opened)
    this.keys.add(k);
    e.preventDefault();
    e.stopImmediatePropagation();                    // (the game underneath is paused, but it should not see these keys go down)
  }

  // -- the simulation --------------------------------------------------------------------------------------------------------------
  makeTarget() {
    // The camera starts at a random bearing; the target starts at the very edge of the radar (RADAR_RANGE) somewhere else (50-150 degrees
    // to one side), at 350-700 m. It flies a straight line at a constant speed that passes the gun at a closest distance of PASS_MIN..PASS_MAX
    // and carries on: small and far at first, big and close in the middle, small and far again at the end.
    this.yaw = rand(0, TAU);
    this.pitch = rand(8, 16) * D2R;
    const az = this.yaw + (Math.random() < 0.5 ? 1 : -1) * rand(50, 150) * D2R;
    const alt = rand(350, 700), R = rand(0.93, 0.99) * RADAR_RANGE, Rh = Math.sqrt(R * R - alt * alt);
    const pos = [Math.sin(az) * Rh, alt, Math.cos(az) * Rh];
    const side = Math.random() < 0.5 ? 1 : -1;
    const pass = rand(PASS_MIN, PASS_MAX);
    // the point it flies past: `pass` m from the gun, sideways of the line from the gun to where it starts
    const aim = [Math.cos(az) * side * pass, 0, -Math.sin(az) * side * pass];
    const h = norm([aim[0] - pos[0], 0, aim[2] - pos[2]]);
    const speed = rand(SPEED_MIN, SPEED_MAX);
    this.target = {
      pos, vel: [h[0] * speed, rand(-1.5, 1.5), h[2] * speed], speed, alive: true,
      hits: 0, need: HITS_MIN + Math.floor(Math.random() * (HITS_MAX - HITS_MIN + 1)), smokeAcc: 0,
    };
  }
  /**
   * Other radar contacts, so the real drone has to be looked for: birds, light aircraft, a high airliner and a couple of "lookalikes" that
   * move like the drone but are smaller or fainter. Some carry a velocity tick and an up / level / down marker, some don't. They only
   * exist on the radar (the camera never shows them) and leave the screen and come back from another side.
   */
  makeDecoy(kind, anywhere) {
    if (!kind) {
      const r = Math.random();
      kind = r < 0.38 ? "bird" : r < 0.72 ? "light" : r < 0.88 ? "airliner" : "lookalike";
    }
    const d = { kind, ph: rand(0, TAU), flick: rand(0.15, 0.6), vel: [0, 0, 0], pos: [0, 0, 0] };
    let speed, alt;
    if (kind === "bird") { speed = rand(6, 18); alt = rand(30, 350); d.size = rand(0.4, 0.6); d.alpha = rand(0.22, 0.42); d.tick = Math.random() < 0.25; d.icon = Math.random() < 0.3; }
    else if (kind === "light") { speed = rand(35, 65); alt = rand(200, 1100); d.size = rand(0.55, 0.8); d.alpha = rand(0.35, 0.6); d.tick = Math.random() < 0.7; d.icon = Math.random() < 0.55; }
    else if (kind === "airliner") { speed = rand(190, 245); alt = rand(2800, 4200); d.size = rand(0.6, 0.85); d.alpha = rand(0.3, 0.5); d.tick = true; d.icon = Math.random() < 0.5; }
    else { speed = rand(55, 100); alt = rand(300, 800); d.size = rand(0.68, 0.88); d.alpha = rand(0.5, 0.72); d.tick = Math.random() < 0.8; d.icon = Math.random() < 0.7; }
    // either anywhere inside the radar (at the start) or at its edge, flying inwards
    const az = rand(0, TAU);
    const R = anywhere ? RADAR_RANGE * Math.sqrt(rand(0.04, 0.95)) : RADAR_RANGE * rand(0.96, 1.02);
    const heading = anywhere ? rand(0, TAU) : az + Math.PI + rand(-1.1, 1.1);
    d.pos = [Math.sin(az) * R, alt, Math.cos(az) * R];
    d.vel = [Math.sin(heading) * speed, rand(-1.2, 1.2), Math.cos(heading) * speed];
    return d;
  }

  /** A faint speck of radar noise (ground clutter is thicker near the middle); its place is drawn again every time the sweep passes it. */
  makeClutter() {
    return { az: rand(0, TAU), r: RADAR_RANGE * Math.pow(Math.random(), 1.5), a: rand(0.2, 0.5), s: rand(0.7, 1.5), lastSince: 99 };
  }

  stepDecoys(dt) {
    // (a contact is only "found" at the normal zoom or tighter: lockFov() is 0 when zoomed out, so nothing is found then)
    const fovHalf = this.lockFov() / 2;
    const vhalf = this.size?.w ? Math.atan(Math.tan(fovHalf) * (this.size.h / this.size.w)) : null;
    for (let i = 0; i < this.decoys.length; i++) {
      const d = this.decoys[i];
      for (let k = 0; k < 3; k++) d.pos[k] += d.vel[k] * dt;
      // a contact the camera has looked at is found out to be a fake: its blip is gone (the radar does not show it again)
      if (d.found) { d.foundS += dt; if (d.foundS > FOUND_FADE_S) { this.decoys.splice(i, 1); i--; } continue; }
      if (this.phase === "live" && vhalf != null) {
        const range = Math.hypot(d.pos[0], d.pos[2]);
        const dYaw = wrapPi(Math.atan2(d.pos[0], d.pos[2]) - this.yaw);
        const dEl = Math.atan2(d.pos[1] - CAM_H, range) - this.pitch;
        if (Math.abs(dYaw) < fovHalf && Math.abs(dEl) < vhalf) { d.found = true; d.foundS = 0; continue; }
      }
      if (Math.hypot(d.pos[0], d.pos[2]) > RADAR_RANGE * 1.08 || d.pos[1] < 5) this.decoys[i] = this.makeDecoy(d.kind === "lookalike" ? "lookalike" : null, false);
    }
  }

  setZoom(z) {
    z = clamp(z, ZOOM_MIN, ZOOM_MAX);
    if (Math.abs(z - ZOOM_NORMAL) < 0.03) z = ZOOM_NORMAL;      // (the wheel steps are multiplicative: snap to the normal zoom so it can be hit exactly)
    if (Math.abs(z - this.zoomTo) < 1e-3) return;
    this.zoomTo = z;
    const now = performance.now();
    if (now - this.zoomSoundAt > 220) { this.zoomSoundAt = now; this.sounds.play("flak_zoom.wav", { gain: 0.8 }); }
  }

  /** The horizontal field of view now (radians): the lens narrows with the zoom. */
  fov() { return 2 * Math.atan(Math.tan(FOV_H / 2) / this.zoom); }
  /** The lock-on and finding contacts only work at the normal zoom or tighter (the zoom eases towards 1 from below, so a hair under counts). */
  lockReady() { return this.zoom >= ZOOM_NORMAL - 0.03; }
  /** The field of view that counts for the lock-on and for finding contacts (the view itself when lockReady). */
  lockFov() { return this.lockReady() ? this.fov() : 0; }

  /** The turret's turning sound follows how fast the aim is turning (rad/s), and the zoom eases towards its target. */
  stepZoomAndSound(dt) {
    this.zoom += (this.zoomTo - this.zoom) * (1 - Math.exp(-dt / ZOOM_TAU_S));
    let w = 0, rx = 0, ry = 0;
    if (this.phase === "live" && this.lastAim && dt > 0) {
      rx = wrapPi(this.yaw - this.lastAim.yaw) * Math.cos(this.pitch) / dt;
      ry = (this.pitch - this.lastAim.pitch) / dt;
      w = Math.abs(rx) + Math.abs(ry);
    }
    this.lastAim = { yaw: this.yaw, pitch: this.pitch };
    const sm = 1 - Math.exp(-dt / 0.12);
    this.rate.x += (rx - this.rate.x) * sm;
    this.rate.y += (ry - this.rate.y) * sm;
    this.turnRate = (this.turnRate || 0) + (w - (this.turnRate || 0)) * (1 - Math.exp(-dt / 0.12));   // (mouse events come in bursts: the average rate)
    const want = this.phase === "live" ? TURN_GAIN * Math.min(1, this.turnRate / TURN_FULL) : 0;
    this.turnGain += (want - this.turnGain) * (1 - Math.exp(-dt / 0.06));
    this.turning?.setGain(this.turnGain);              // (every frame: the loop goes quiet by itself if it isn't told)
  }

  /**
   * The red line: it always starts in the middle of the crosshair and ends where the round would hit in the target's own frame: where a
   * round fired along the aim right now will be when its flight time is up, minus how far the target moves in that time (fire-control
   * estimate: heading, flight time at the muzzle speed, drop under gravity). The player aims by eye and fires when the END of the line is on
   * the drone: the lead / range work is done for them, but they still have to put the end on the target. The estimate is not exact: it has
   * a slowly wandering error (a random process, stronger at a longer range) plus a little jitter at every update. The displacement is
   * updated PRED_HZ times a second and held between; the end follows the aim every frame (see drawHud).
   * pred.disp = target displacement during the flight incl. error (m), pred.T = the flight time (s); no line with no target alive.
   */
  /** Is the drone in the camera's view? After LOCK_S seconds without a break it is marked (locked); any break, even for a moment, drops the lock. */
  trackTarget(dt) {
    const t = this.target;
    let inView = false;
    if (t.alive) {
      const { w: W, h: H } = this.size;
      const B = basis(this.yaw + this.kick.yaw, this.pitch + this.kick.pitch);
      const p = this.project([t.pos[0], t.pos[1] - CAM_H, t.pos[2]], B, (W / 2) / Math.tan(FOV_H / 2) * this.zoom, W, H);
      inView = this.lockReady() && !!p && p[0] >= 0 && p[0] <= W && p[1] >= 0 && p[1] <= H;
    }
    this.lockS = inView ? this.lockS + dt : 0;
    this.lockOn = inView && this.lockS >= LOCK_S;
    // the lock-on tone runs from the moment the drone comes into view and is cut off if it leaves before the lock is made
    if (inView && !this.lockOn && !this.preLock) this.preLock = this.sounds.play(PRE_LOCK.name, { gain: PRE_LOCK.gain });
    else if (!inView) this.stopPreLock();
  }
  stopPreLock() { this.preLock?.stop(); this.preLock = null; }

  /** The stage 2 loop fades in while locked on and out (and stops) when the lock is lost. Every frame. */
  stepStage2(dt) {
    const want = this.phase === "live" && this.lockOn ? STAGE2.gain : 0;
    if (want > 0 && !this.stage2) { this.stage2 = this.sounds.loop(STAGE2.name, { gain: 0 }); this.stage2Gain = 0; }
    if (!this.stage2) return;
    const step = STAGE2.gain * dt / STAGE2.fadeS;
    this.stage2Gain += clamp(want - this.stage2Gain, -step, step);
    this.stage2.setGain(this.stage2Gain);
    if (want === 0 && this.stage2Gain <= 0.001) { this.stage2.stop(); this.stage2 = null; }
  }

  updatePrediction(dt) {
    const p = this.pred;
    p.ms += dt * 1000;
    if (p.sample && p.ms < 1000 / PRED_HZ) return;
    const step = Math.max(1 / PRED_HZ, p.ms / 1000);
    p.ms = 0;
    const t = this.target;
    const cam = [0, CAM_H, 0];
    p.sample = true;
    if (!t.alive) { p.disp = null; return; }
    const rate = this.rate;
    // flight time of a round that meets the target where it will be (the drop under gravity is part of the round's flight, not of this point)
    let T = Math.hypot(t.pos[0], t.pos[1] - CAM_H, t.pos[2]) / MUZZLE_SPEED;
    for (let i = 0; i < 16; i++) {
      T = Math.min(T, SHELL_LIFE_S);
      const q = [t.pos[0] + t.vel[0] * T, t.pos[1] + t.vel[1] * T + 0.5 * GRAVITY * T * T, t.pos[2] + t.vel[2] * T];
      T = Math.hypot(q[0] - cam[0], q[1] - cam[1], q[2] - cam[2]) / MUZZLE_SPEED;
    }
    T = Math.min(T, SHELL_LIFE_S);
    // the searching line: the round leaves along the aim and stays there while the view turns on, so it ends up opposite to the turn
    // (right / down angles), and a little lower for the drop (g T / 2V at that flight time); no error on this one
    p.sx = -rate.x * T;
    p.sy = rate.y * T + GRAVITY * T / (2 * MUZZLE_SPEED);
    // the estimate's error: a slowly wandering offset (Ornstein-Uhlenbeck, time constant PRED_NOISE_TAU_S) + jitter, as an angle at the target
    const range = Math.hypot(t.pos[0] + t.vel[0] * T - cam[0], t.pos[1] + t.vel[1] * T - cam[1], t.pos[2] + t.vel[2] * T - cam[2]);
    const sigma = PRED_NOISE_BASE + PRED_NOISE_PER_M * range;
    const k = Math.exp(-step / PRED_NOISE_TAU_S), s = sigma * Math.sqrt(1 - k * k);
    p.nx = (p.nx || 0) * k + s * gauss();
    p.ny = (p.ny || 0) * k + s * gauss();
    const { r, u } = basis(this.yaw, this.pitch);
    const ex = (p.nx + PRED_JITTER * sigma * gauss()) * range, ey = (p.ny + PRED_JITTER * sigma * gauss()) * range;
    // the red square's jitter (origin x / y and half size, as angles): the same kind of error as the line's jitter, BOX_JITTER_DIV times smaller
    const bj = PRED_JITTER * sigma / BOX_JITTER_DIV;
    p.bj = [bj * gauss(), bj * gauss(), bj * gauss()];
    // how far the target moves while the round flies (plus the estimate's error)
    p.disp = [t.vel[0] * T + r[0] * ex + u[0] * ey, t.vel[1] * T + r[1] * ex + u[1] * ey, t.vel[2] * T + r[2] * ex + u[2] * ey];
    p.T = T;
  }
  tryFire() {
    if (this.phase !== "live" || this.cool > 0) return;
    this.cool = COOLDOWN_MS;
    this.fired++;
    const side = this.fired % 2 ? -1 : 1;
    const { f, r, u } = basis(this.yaw, this.pitch);
    const dir = norm([f[0] + (r[0] * gauss() + u[0] * gauss()) * SPREAD, f[1] + (r[1] * gauss() + u[1] * gauss()) * SPREAD, f[2] + (r[2] * gauss() + u[2] * gauss()) * SPREAD]);
    const o = [0, CAM_H, 0];
    const pos = [o[0] + r[0] * BARREL_X * side + u[0] * BARREL_Y + f[0] * 3.5, o[1] + r[1] * BARREL_X * side + u[1] * BARREL_Y + f[1] * 3.5,
      o[2] + r[2] * BARREL_X * side + u[2] * BARREL_Y + f[2] * 3.5];
    this.shells.push({ pos, vel: dir.map((c) => c * MUZZLE_SPEED), age: 0, tracer: this.fired % TRACER_EVERY === 0, trail: [pos.slice()], dead: false });
    // recoil: the picture kicks up (and a little sideways), shakes, punches in; the barrel flash lights the picture
    const a = rand(0, TAU), m = RECOIL_ANGLE * rand(0.55, 1), b = rand(0, TAU);      // (a different direction every shot)
    this.kick.yaw += Math.cos(a) * m;
    this.kick.pitch += Math.sin(a) * m;
    this.kick.vx = Math.cos(b); this.kick.vy = Math.sin(b);
    this.kick.shake = 1;
    this.flash = Math.max(this.flash, 0.22);
    this.playShot();
  }

  playShot() {
    if (!this.shots.length) return;
    let i = Math.floor(Math.random() * this.shots.length);
    if (this.shots.length > 1 && i === this.lastClip) i = (i + 1 + Math.floor(Math.random() * (this.shots.length - 1))) % this.shots.length;
    this.lastClip = i;
    this.sounds.play(this.shots[i], { gain: 0.95, rate: rand(0.97, 1.03) });
  }

  /** Is the segment a-b through the target's volume? */
  hits(a, b) {
    const t = this.target;
    const F = norm(t.vel), R = norm([F[2], 0, -F[0]]), U = cross(F, R);
    const local = (p) => { const q = [p[0] - t.pos[0], p[1] - t.pos[1], p[2] - t.pos[2]]; return [dot(q, R) / HIT_AXES[0], dot(q, U) / HIT_AXES[1], dot(q, F) / HIT_AXES[2]]; };
    const p = local(a), q = local(b);
    const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
    const dd = dot(d, d) || 1e-9;
    const s = clamp(-dot(p, d) / dd, 0, 1);
    const c = [p[0] + d[0] * s, p[1] + d[1] * s, p[2] + d[2] * s];
    return dot(c, c) < 1;
  }

  step(dt) {
    const k = this.kick;
    k.pitch *= Math.exp(-dt / RECOIL_DECAY_S);
    k.yaw *= Math.exp(-dt / RECOIL_DECAY_S);
    k.shake *= Math.exp(-dt / SHAKE_DECAY_S);
    this.flash *= Math.exp(-dt / 0.18);
    this.hintMs -= dt * 1000;
    this.stepZoomAndSound(dt);
    this.stepDecoys(dt);
    // the debris, the smoke
    for (const d of this.debris) { d.vel[1] -= GRAVITY * dt; for (let i = 0; i < 3; i++) d.pos[i] += d.vel[i] * dt; d.rot += d.spin * dt; d.age += dt; }
    this.debris = this.debris.filter((d) => d.age < 6);
    for (const p of this.puffs) { p.age += dt; p.pos[1] += p.rise * dt; for (const i of [0, 2]) p.pos[i] += p.drift[i / 2] * dt; }
    this.puffs = this.puffs.filter((p) => p.age < p.life);
    for (const s of this.sparks) s.age += dt;
    this.sparks = this.sparks.filter((s) => s.age < 0.45);
    for (const e of this.embers) { e.vel[1] -= GRAVITY * dt; for (let i = 0; i < 3; i++) e.pos[i] += e.vel[i] * dt; e.age += dt; }
    this.embers = this.embers.filter((e) => e.age < e.life);
    if (this.fireball) { this.fireball.age += dt; if (this.fireball.age > 1.1) this.fireball = null; }
    this.emitSmoke(dt);
    this.stepStage2(dt);

    if (this.phase === "live") {
      this.time += dt;
      this.cool = Math.max(0, this.cool - dt * 1000);
      // aiming with the keys
      const sc = KEY_RATE * dt / this.zoom;
      if (this.keys.has("ArrowLeft") || this.keys.has("KeyA")) this.yaw -= sc;
      if (this.keys.has("ArrowRight") || this.keys.has("KeyD")) this.yaw += sc;
      if (this.keys.has("ArrowUp") || this.keys.has("KeyW")) this.pitch += sc;
      if (this.keys.has("ArrowDown") || this.keys.has("KeyS")) this.pitch -= sc;
      this.pitch = clamp(this.pitch, PITCH_MIN, PITCH_MAX);
      if (this.held) this.tryFire();
      this.trackTarget(dt);
      this.updatePrediction(dt);
      this.advance(dt);
      const t = this.target;
      const range = Math.hypot(t.pos[0], t.pos[1] - CAM_H, t.pos[2]);
      if (t.alive && (this.time > TIME_LIMIT_S || range > MAX_RANGE)) this.setPhase("lost");
    } else if (this.phase === "won" || this.phase === "lost") {
      this.cool = Math.max(0, this.cool - dt * 1000);
      this.advance(dt, false);
    }
    // nobody clicked: the system engages by itself (the mouse is then captured by the first click)
    if (this.phase === "ready" && this.phaseMs > AUTO_ENGAGE_MS) this.setPhase("live");
    this.yaw = ((this.yaw % TAU) + TAU) % TAU;
  }

  /** Moves the target and the rounds by dt, testing every round's path against the target. */
  advance(dt, flying = true) {
    const t = this.target;
    const n = Math.max(1, Math.ceil(dt / 0.004));
    const h = dt / n;
    for (let s = 0; s < n; s++) {
      if (t.alive) for (let i = 0; i < 3; i++) t.pos[i] += t.vel[i] * h;
      for (const sh of this.shells) {
        if (sh.dead) continue;
        const a = sh.pos.slice();
        sh.vel[1] -= GRAVITY * h;
        for (let i = 0; i < 3; i++) sh.pos[i] += sh.vel[i] * h;
        sh.age += h;
        if (t.alive && flying && this.hits(a, sh.pos)) { sh.dead = true; this.onHit(sh.pos); }
        else if (sh.age > SHELL_LIFE_S || sh.pos[1] < 0) sh.dead = true;
      }
    }
    for (const sh of this.shells) {
      if (sh.tracer) { sh.trail.push(sh.pos.slice()); if (sh.trail.length > 28) sh.trail.shift(); }
    }
    this.shells = this.shells.filter((sh) => !sh.dead || (sh.tracer && sh.trail.length && (sh.fade = (sh.fade || 0) + dt) < 0.5));
  }

  /** A round went through the target: a spark, and smoke from the first hit on; it comes down at its last hit. */
  onHit(at) {
    const t = this.target;
    t.hits++;
    this.addSparks(at, t);      // (white-hot metal on white-hot metal: a hard flash at the impact and a shower of streaks; the picture itself is not lit)
    if (t.hits >= t.need) this.shootDown();
  }

  /** An impact: a flash at the point and a spray of sparks that start with the drone's velocity, fly out, fall and burn out. */
  addSparks(at, t) {
    this.sparks.push({ pos: at.slice(), age: 0 });
    const n = Math.floor(rand(22, 34));
    for (let i = 0; i < n; i++) {
      const sp = rand(10, 75) * (Math.random() < 0.2 ? 1.6 : 1);
      const d = norm([gauss(), gauss() * 0.9 + 0.25, gauss()]);
      this.embers.push({
        pos: at.slice(), vel: [t.vel[0] * 0.85 + d[0] * sp, t.vel[1] * 0.85 + d[1] * sp, t.vel[2] * 0.85 + d[2] * sp],
        age: 0, life: rand(0.25, 0.75), w: rand(0.7, 1.4),
      });
    }
  }

  /** The smoke trail of a damaged drone: puffs left behind it, where they stay. */
  emitSmoke(dt) {
    const t = this.target;
    if (!t.alive || t.hits < 1) return;
    const thick = t.hits >= THICK_HITS;         // (from the third hit on: a dense, wide trail)
    t.smokeAcc += dt * (thick ? THICK_PER_S : SMOKE_PER_S * t.hits);
    const F = norm(t.vel);
    while (t.smokeAcc >= 1) {
      t.smokeAcc -= 1;
      const back = rand(3, 8);
      const wide = thick ? 1.8 : 1;
      this.puffs.push({
        pos: [t.pos[0] - F[0] * back + gauss() * 0.8 * wide, t.pos[1] - F[1] * back + gauss() * 0.8 * wide, t.pos[2] - F[2] * back + gauss() * 0.8 * wide],
        age: 0, life: rand(3.5, 5.5) * (thick ? THICK_LIFE : 1), size: rand(2.2, 3.8) * (thick ? THICK_SIZE : 1), rise: rand(0.3, 1.5), drift: [0, 0], light: true,
        alpha: thick ? THICK_ALPHA : 0.4,
      });
    }
  }

  shootDown() {
    const t = this.target;
    t.alive = false;
    this.hit = true;
    const p = t.pos.slice();
    this.fireball = { pos: p, age: 0 };
    this.flash = 0.7;
    for (let i = 0; i < 22; i++) {
      const sp = rand(5, 38);
      const d = norm([gauss(), Math.abs(gauss()) * 0.7 + 0.1, gauss()]);
      this.debris.push({ pos: p.slice(), vel: [t.vel[0] * 0.6 + d[0] * sp, t.vel[1] * 0.6 + d[1] * sp, t.vel[2] * 0.6 + d[2] * sp], rot: rand(0, TAU), spin: rand(-9, 9), size: rand(0.5, 2.6), age: 0 });
    }
    for (let i = 0; i < 12; i++) {
      this.puffs.push({ pos: [p[0] + gauss() * 4, p[1] + gauss() * 3, p[2] + gauss() * 4], age: -rand(0, 0.35), life: rand(2, 3.6), size: rand(5, 11), rise: rand(0, 6), drift: [t.vel[0] * 0.3, t.vel[2] * 0.3] });
    }
    this.sounds.play("rpg_explosion", { gain: 0.8, rate: 0.85 });
    this.setPhase("won");
  }

  setPhase(p) {
    if (p === "live") this.armedAt = performance.now();                 // (the race clock counts from here ...)
    if ((p === "won" || p === "lost") && this.endedAt == null) this.endedAt = performance.now();   // ... to here
    this.phase = p;
    this.phaseMs = 0;
    this.held = false;
    if (p !== "live") { this.lockOn = false; this.lockS = 0; this.stopPreLock(); }     // (the stage 2 loop fades out by itself)
  }

  // -- the frame -------------------------------------------------------------------------------------------------------------------
  frame(now) {
    this.raf = requestAnimationFrame((t) => this.frame(t));
    const dt = clamp((now - this.last) / 1000, 0, 0.05);
    this.last = now;
    this.phaseMs += dt * 1000;
    // (the loop goes quiet by itself if it is not told to go on; it fades with the picture at the end)
    this.ambience?.setGain(AMBIENCE.gain * (this.phase === "out" ? clamp(1 - this.phaseMs / FADE_MS, 0, 1) : 1));
    try {
      this.step(dt);
      if (this.phase === "won" && this.phaseMs > WON_MS) this.setPhase("out");
      else if (this.phase === "lost" && this.phaseMs > LOST_MS) this.setPhase("out");
      this.resize();
      try { this.render(now / 1000); } catch (err) { console.error("[chaos] spaag interface render failed:", err); }   // (a drawing error must not keep the sequence from ending)
      if (this.phase === "out" && this.phaseMs > FADE_MS) {
        const done = this.onDone;
        this.onDone = null;
        cancelAnimationFrame(this.raf);
        done?.(this.hit);
      }
    } catch (err) {
      console.error("[chaos] spaag interface frame failed:", err);
    }
  }

  resize() {
    const c = this.canvas;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = Math.max(160, Math.round(c.clientWidth * dpr)), h = Math.max(100, Math.round(c.clientHeight * dpr));
    if (w !== c.width || h !== c.height) { c.width = w; c.height = h; this.vignette = null; }
    this.size.w = w; this.size.h = h;
  }

  makeNoise() {
    const n = 96, c = document.createElement("canvas");
    c.width = n; c.height = n;
    const g = c.getContext("2d");
    const im = g.createImageData(n, n);
    for (let i = 0; i < n * n; i++) {
      const v = Math.random();
      const b = v * v * 255;
      im.data[i * 4] = b; im.data[i * 4 + 1] = b; im.data[i * 4 + 2] = b; im.data[i * 4 + 3] = 255;
    }
    g.putImageData(im, 0, 0);
    return c;
  }

  makeScanlines() {
    // one cell of a pixel grid: a dark line along the top and the left edge
    const c = document.createElement("canvas");
    c.width = 3; c.height = 3;
    const g = c.getContext("2d");
    g.fillStyle = "rgba(0,0,0,0.85)";
    g.fillRect(0, 0, 3, 1);
    g.fillRect(0, 1, 1, 2);
    return c;
  }
  /** Projects a world point (relative to the camera) through the view (yaw, pitch); returns [x, y, depth] in px or null (behind). */
  project(rel, B, focal, W, H) {
    const zc = dot(rel, B.f);
    if (zc < 0.5) return null;
    return [W / 2 + focal * dot(rel, B.r) / zc, H / 2 - focal * dot(rel, B.u) / zc, zc];
  }

  render(sec) {
    const { ctx, size } = this;
    const W = size.w, H = size.h, u = H / 500;
    const k = this.kick;
    // what the picture shows: the aim plus the recoil's kick
    const vyaw = this.yaw + k.yaw, vpitch = this.pitch + k.pitch;
    const B = basis(vyaw, vpitch);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.filter = "none";

    // the camera image is drawn at a low resolution and blown up without smoothing: a digital sensor's pixels
    const lw = Math.max(80, Math.round(W / PIXEL)), lh = Math.max(50, Math.round(H / PIXEL));
    if (!this.low || this.low.width !== lw || this.low.height !== lh) {
      this.low = document.createElement("canvas");
      this.low.width = lw; this.low.height = lh;
      this.lowCtx = this.low.getContext("2d");
    }
    const lc = this.lowCtx, lu = lh / 500, lfocal = (lw / 2) / Math.tan(FOV_H / 2) * this.zoom;
    const sh = k.shake * SHAKE_PX * lu * this.zoom;       // (shake and shift are on screen: a zoomed view shows them bigger, as the kick itself)
    lc.setTransform(1, 0, 0, 1, 0, 0);
    lc.globalAlpha = 1;
    lc.globalCompositeOperation = "source-over";
    lc.fillStyle = "#000";
    lc.fillRect(0, 0, lw, lh);
    // the scene, shaken and punched in a little by the recoil
    lc.save();
    const punch = 1 + 0.047 * k.shake * this.zoom;
    lc.translate(lw / 2 + (Math.random() - 0.5) * 2 * sh + k.shake * k.vx * SHIFT_PX * lu * this.zoom, lh / 2 + (Math.random() - 0.5) * 2 * sh + k.shake * k.vy * SHIFT_PX * lu * this.zoom);
    lc.rotate((Math.random() - 0.5) * 2 * sh * 0.0016);
    lc.scale(punch, punch);
    lc.translate(-lw / 2, -lh / 2);
    const M = lc.getTransform();                 // (shake, shift and punch-in: the red square has to follow the drone through them)
    this.drawWorld(lc, B, vyaw, vpitch, lfocal, lw, lh, lu);
    this.targetPx = null;
    this.drawTarget(lc, B, lfocal, lw, lh, lu);
    this.lockBox = null;
    if (this.lockOn && this.targetPx && this.target.alive) {
      const tp = this.targetPx, kx = W / lw, ky = H / lh;
      this.lockBox = {
        x: (M.a * tp.x + M.c * tp.y + M.e) * kx, y: (M.b * tp.x + M.d * tp.y + M.f) * ky,
        half: Math.max(15 * u, tp.span * Math.hypot(M.a, M.b) * kx * 0.8),
      };
    }
    this.drawShells(lc, B, lfocal, lw, lh, lu);
    this.drawExplosion(lc, B, lfocal, lw, lh, lu);
    lc.restore();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.low, 0, 0, W, H);
    ctx.imageSmoothingEnabled = true;

    this.drawNightVision(ctx, W, H, u, sec);
    this.drawHud(ctx, W, H, u, sec);
    this.drawRadar(ctx, W, H, u, sec);
    this.drawMessages(ctx, W, H, u, sec);
    // fade to black at the end
    if (this.phase === "out") {
      ctx.fillStyle = `rgba(0,0,0,${clamp(this.phaseMs / FADE_MS, 0, 1)})`;
      ctx.fillRect(0, 0, W, H);
    }
  }

  // -- the scene -------------------------------------------------------------------------------------------------------------------
  drawWorld(ctx, B, vyaw, vpitch, focal, W, H, u) {
    const hy = H / 2 + focal * Math.tan(vpitch);              // the horizon
    // the picture is black in the middle and goes to grey towards the edges (the camera's own falloff), whatever it looks at
    const g = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.hypot(W, H) * 0.5);
    g.addColorStop(0, "rgb(16,16,17)");
    g.addColorStop(0.5, "rgb(52,52,54)");
    g.addColorStop(1, "rgb(132,132,134)");
    ctx.fillStyle = g;
    ctx.fillRect(-W, -H, W * 3, H * 3);    // clouds (soft lighter / darker patches: they are what slides past while the camera turns)
    for (const c of this.clouds) {
      const dir = basis(c.az, c.el).f;
      const rel = dir.map((v) => v * 1000);
      const p = this.project(rel, B, focal, W, H);
      if (!p) continue;
      const rpx = focal * Math.tan(c.r);
      if (p[0] < -rpx * c.st || p[0] > W + rpx * c.st || p[1] < -rpx || p[1] > H + rpx) continue;
      ctx.save();
      ctx.translate(p[0], p[1]);
      ctx.scale(c.st, 1);
      const cg = ctx.createRadialGradient(0, 0, 0, 0, 0, rpx);
      cg.addColorStop(0, `rgba(205,205,208,${c.a})`);
      cg.addColorStop(1, "rgba(205,205,208,0)");
      ctx.fillStyle = cg;
      ctx.beginPath(); ctx.arc(0, 0, rpx, 0, TAU); ctx.fill();
      ctx.restore();
    }
    // the ground and its hills
    if (hy < H + 40 * u) {
      ctx.fillStyle = "rgba(0,0,0,0.8)";
      ctx.beginPath();
      ctx.moveTo(-W, H + 200);
      for (let x = -20; x <= W + 20; x += 12) {
        const az = vyaw + Math.atan((x - W / 2) / focal);
        let e = 0.012;
        for (const h of this.hills) e += 0.0042 * h.a * Math.sin(az * h.k + h.ph);
        ctx.lineTo(x, hy - focal * Math.max(0.002, e));
      }
      ctx.lineTo(W * 2, H + 200);
      ctx.closePath();
      ctx.fill();
    }
  }

  /** The X-47B as a black silhouette, a little blurred. */
  drawTarget(ctx, B, focal, W, H, u) {
    const t = this.target;
    if (!t.alive) return;
    const rel = [t.pos[0], t.pos[1] - CAM_H, t.pos[2]];
    const F = norm(t.vel), R = norm([F[2], 0, -F[0]]), U = cross(F, R);
    const world = (p) => [rel[0] + R[0] * p[0] + U[0] * p[1] + F[0] * p[2], rel[1] + R[1] * p[0] + U[1] * p[1] + F[1] * p[2], rel[2] + R[2] * p[0] + U[2] * p[1] + F[2] * p[2]];
    const path = new Path2D();
    let any = false, minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (const tri of X47B) {
      const pr = tri.map((p) => this.project(world(p), B, focal, W, H));
      if (pr.some((p) => !p)) continue;
      // every triangle wound the same way, so that the one path fills as a union (nonzero rule)
      const area = (pr[1][0] - pr[0][0]) * (pr[2][1] - pr[0][1]) - (pr[2][0] - pr[0][0]) * (pr[1][1] - pr[0][1]);
      if (area < 0) pr.reverse();
      path.moveTo(pr[0][0], pr[0][1]); path.lineTo(pr[1][0], pr[1][1]); path.lineTo(pr[2][0], pr[2][1]); path.closePath();
      for (const p of pr) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
      any = true;
    }
    if (!any) return;
    const span = Math.max(maxX - minX, maxY - minY);
    this.targetPx = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, span };
    if (maxX < -50 || minX > W + 50 || maxY < -50 || minY > H + 50) return;
    const blur = clamp(span * 0.011, 0.6, 1.5);        // (px of the camera image, which is drawn blown up)
    ctx.save();
    if ("filter" in ctx) ctx.filter = `blur(${blur.toFixed(2)}px)`;
    else { ctx.shadowColor = "rgb(0,0,0)"; ctx.shadowBlur = blur * 2.5; }
    // a faint light edge (a digital camera sharpens edges), so the black shape also shows against the black middle of the picture
    ctx.strokeStyle = "rgba(210,210,214,0.5)";
    ctx.lineWidth = Math.max(2, span * 0.03);
    ctx.stroke(path);
    ctx.fillStyle = "rgb(0,0,0)";
    ctx.strokeStyle = "rgb(0,0,0)";
    ctx.lineWidth = Math.max(1, span * 0.012);
    ctx.fill(path);
    ctx.stroke(path);
    ctx.restore();
  }

  /**
   * The rounds' tracers. Each is drawn as ONE tapered ribbon (thin and faint at the tail, thick and bright at the head) filled with a linear
   * gradient, plus one wider, fainter ribbon for the glow: two fills a round. (It used to be one stroke per trail segment, each with its own
   * shadowBlur: ~28 blurred strokes a round, 25 rounds a frame, the most expensive thing the interface drew.) The head is a cached sprite.
   */
  drawShells(ctx, B, focal, W, H, u) {
    if (!this.shells.length) return;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const margin = 60 * u;
    for (const sh of this.shells) {
      if (!sh.tracer) continue;
      const trail = sh.trail, n = trail.length;
      const fade = sh.dead ? 1 - clamp((sh.fade || 0) / 0.5, 0, 1) : 1;
      if (fade <= 0 || !n) continue;
      // the trail's points on screen, with their brightness k (older = fainter); a run is a stretch of points that are all in front of the camera
      const xs = [], ys = [], ks = [];
      let head = null, minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
      for (let i = 0; i < n; i++) {
        const p = trail[i];
        const q = this.project([p[0], p[1] - CAM_H, p[2]], B, focal, W, H);
        if (!q) { head = null; xs.length = 0; ys.length = 0; ks.length = 0; continue; }   // (behind the camera: only what follows is drawn)
        xs.push(q[0]); ys.push(q[1]); ks.push(((i + 1) / n) * fade);
        head = q;
        if (q[0] < minX) minX = q[0]; if (q[0] > maxX) maxX = q[0];
        if (q[1] < minY) minY = q[1]; if (q[1] > maxY) maxY = q[1];
      }
      if (maxX < -margin || minX > W + margin || maxY < -margin || minY > H + margin) continue;       // (all off the picture)
      const m = xs.length;
      if (m >= 2) {
        const x0 = xs[0], y0 = ys[0], x1 = xs[m - 1], y1 = ys[m - 1];
        if (Math.abs(x1 - x0) + Math.abs(y1 - y0) > 0.5) {
          this.fillRibbon(ctx, xs, ys, ks, u, 6 * u, 0.22, x0, y0, x1, y1);     // the glow (the blur it replaces reached ~12 u at the head)
          this.fillRibbon(ctx, xs, ys, ks, u, 0, 1.1, x0, y0, x1, y1);          // the streak itself
        }
      }
      // the round itself: a bright, blooming head
      if (head && !sh.dead) {
        const r = 7 * u, s = this.headSprite(r);
        ctx.drawImage(s, head[0] - s.width / 2, head[1] - s.height / 2);
      }
    }
    ctx.restore();
  }

  /** Fills the tapered strip along the points (half width (1.6 + 2.2 k) u / 2 + extra k, brightness gain * k) with a gradient from tail to head. */
  fillRibbon(ctx, xs, ys, ks, u, extra, gain, x0, y0, x1, y1) {
    const m = xs.length;
    const lx = [], ly = [], rx = [], ry = [];
    for (let i = 0; i < m; i++) {
      const a = Math.max(0, i - 1), b = Math.min(m - 1, i + 1);
      let dx = xs[b] - xs[a], dy = ys[b] - ys[a];
      const l = Math.hypot(dx, dy) || 1;
      dx /= l; dy /= l;
      const hw = 0.5 * (1.6 + 2.2 * ks[i]) * u + extra * ks[i];
      lx.push(xs[i] - dy * hw); ly.push(ys[i] + dx * hw);
      rx.push(xs[i] + dy * hw); ry.push(ys[i] - dx * hw);
    }
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, `rgba(255,255,255,${Math.min(1, gain * ks[0]).toFixed(3)})`);
    g.addColorStop(1, `rgba(255,255,255,${Math.min(1, gain * ks[m - 1]).toFixed(3)})`);
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(lx[0], ly[0]);
    for (let i = 1; i < m; i++) ctx.lineTo(lx[i], ly[i]);
    for (let i = m - 1; i >= 0; i--) ctx.lineTo(rx[i], ry[i]);
    ctx.closePath();
    ctx.fill();
  }

  /** The round's bloom as a small picture, made once per size (a radial gradient per round per frame is slow). */
  headSprite(r) {
    const key = Math.round(r * 4);
    this.heads ||= new Map();
    let c = this.heads.get(key);
    if (!c) {
      const size = Math.ceil(r * 2) + 2;
      c = document.createElement("canvas");
      c.width = size; c.height = size;
      const g = c.getContext("2d"), cx = size / 2;
      const rg = g.createRadialGradient(cx, cx, 0, cx, cx, r);
      rg.addColorStop(0, "rgba(255,255,255,1)"); rg.addColorStop(0.35, "rgba(235,235,235,0.8)"); rg.addColorStop(1, "rgba(200,200,200,0)");
      g.fillStyle = rg;
      g.beginPath(); g.arc(cx, cx, r, 0, TAU); g.fill();
      this.heads.set(key, c);
    }
    return c;
  }

  drawExplosion(ctx, B, focal, W, H, u) {
    ctx.save();
    // smoke: darker than the bright sky
    for (const p of this.puffs) {
      if (p.age < 0) continue;
      const pr = this.project([p.pos[0], p.pos[1] - CAM_H, p.pos[2]], B, focal, W, H);
      if (!pr) continue;
      const k = p.age / p.life;
      const r = focal * (p.size * (0.5 + k * 1.4)) / pr[2];
      const g = ctx.createRadialGradient(pr[0], pr[1], 0, pr[0], pr[1], r);
      const sc = p.light ? "205,205,208" : "8,8,8";
      g.addColorStop(0, `rgba(${sc},${((p.alpha ?? (p.light ? 0.4 : 0.55)) * (1 - k)).toFixed(3)})`);
      g.addColorStop(1, `rgba(${sc},0)`);
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(pr[0], pr[1], r, 0, TAU); ctx.fill();
    }
    // debris: black shards
    ctx.fillStyle = "rgb(4,8,5)";
    for (const d of this.debris) {
      const pr = this.project([d.pos[0], d.pos[1] - CAM_H, d.pos[2]], B, focal, W, H);
      if (!pr) continue;
      const s = Math.max(1.5, focal * d.size / pr[2]);
      ctx.beginPath();
      for (let i = 0; i < 3; i++) {
        const a = d.rot + i * TAU / 3 + (i === 1 ? 0.5 : 0);
        const x = pr[0] + Math.cos(a) * s * (i === 2 ? 0.5 : 1), y = pr[1] + Math.sin(a) * s * 0.6 * (i === 2 ? 0.5 : 1);
        if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
      }
      ctx.closePath(); ctx.fill();
    }
    // impact: a hard white flash at the point (local, the rest of the picture is not lit) and the sparks as streaks
    ctx.globalCompositeOperation = "lighter";
    for (const s of this.sparks) {
      const pr = this.project([s.pos[0], s.pos[1] - CAM_H, s.pos[2]], B, focal, W, H);
      if (!pr) continue;
      const k = s.age / 0.45, r = Math.max(5 * u, focal * (3 + 9 * Math.sqrt(k)) / pr[2]);
      const a = Math.pow(1 - k, 1.4);
      const g = ctx.createRadialGradient(pr[0], pr[1], 0, pr[0], pr[1], r);
      g.addColorStop(0, `rgba(255,255,255,${a.toFixed(3)})`);
      g.addColorStop(0.25, `rgba(255,255,255,${(a * 0.9).toFixed(3)})`);
      g.addColorStop(1, "rgba(220,220,220,0)");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(pr[0], pr[1], r, 0, TAU); ctx.fill();
    }
    ctx.lineCap = "round";
    for (const e of this.embers) {
      const k = e.age / e.life, TRAIL = 0.045;
      const head = this.project([e.pos[0], e.pos[1] - CAM_H, e.pos[2]], B, focal, W, H);
      const tail = this.project([e.pos[0] - e.vel[0] * TRAIL, e.pos[1] - e.vel[1] * TRAIL - CAM_H, e.pos[2] - e.vel[2] * TRAIL], B, focal, W, H);
      if (!head || !tail) continue;
      const a = Math.min(1, (1 - k) * 1.6);
      ctx.strokeStyle = `rgba(255,255,255,${(a * 0.35).toFixed(3)})`;          // glow
      ctx.lineWidth = (5 * e.w * (1 - k * 0.5)) * u;
      ctx.beginPath(); ctx.moveTo(tail[0], tail[1]); ctx.lineTo(head[0], head[1]); ctx.stroke();
      ctx.strokeStyle = `rgba(255,255,255,${a.toFixed(3)})`;                    // white-hot core
      ctx.lineWidth = Math.max(1.2, 2 * e.w * (1 - k * 0.6) * u);
      ctx.beginPath(); ctx.moveTo(tail[0], tail[1]); ctx.lineTo(head[0], head[1]); ctx.stroke();
    }
    ctx.globalCompositeOperation = "source-over";
    // fireball: a white-hot core that blooms in night vision
    const fb = this.fireball;
    if (fb) {
      const pr = this.project([fb.pos[0], fb.pos[1] - CAM_H, fb.pos[2]], B, focal, W, H);
      if (pr) {
        const k = fb.age / 1.1;
        const r = focal * (6 + 30 * Math.sqrt(k)) / pr[2];
        ctx.globalCompositeOperation = "lighter";
        const g = ctx.createRadialGradient(pr[0], pr[1], 0, pr[0], pr[1], r);
        const a = clamp(1.25 - k * 1.2, 0, 1);
        g.addColorStop(0, `rgba(255,255,255,${a})`);
        g.addColorStop(0.35, `rgba(235,235,235,${a * 0.85})`);
        g.addColorStop(1, "rgba(200,204,208,0)");
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(pr[0], pr[1], r, 0, TAU); ctx.fill();
      }
    }
    ctx.restore();
  }

  // -- the camera's digital look: coarse sensor noise, a pixel grid, now and then a glitch ---------------------------------------------
  drawNightVision(ctx, W, H, u, sec) {
    ctx.save();
    // sensor noise: grey tiles drawn in blocks of camera pixels, a different one at a random offset every frame
    ctx.imageSmoothingEnabled = false;
    ctx.globalCompositeOperation = "screen";
    ctx.globalAlpha = GRAIN;
    const tile = this.noise[Math.floor(Math.random() * this.noise.length)];
    const tw = tile.width * PIXEL * 2, th = tile.height * PIXEL * 2;
    const ox = -Math.floor(Math.random() * tw), oy = -Math.floor(Math.random() * th);
    for (let y = oy; y < H; y += th) for (let x = ox; x < W; x += tw) ctx.drawImage(tile, x, y, tw, th);
    // muzzle flash / explosion light
    if (this.flash > 0.01) {
      ctx.globalAlpha = clamp(this.flash, 0, 0.8);
      ctx.fillStyle = "rgb(235,235,235)";
      ctx.fillRect(0, 0, W, H);
    }
    // the pixel grid
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 0.22;
    ctx.fillStyle = ctx.createPattern(this.scan, "repeat");
    ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = 1;
    ctx.restore();
    // a glitch now and then: a few bands of the picture shifted sideways
    if (this.glitch > 0 || Math.random() < 0.012) {
      if (this.glitch <= 0) this.glitch = 2 + Math.floor(Math.random() * 3);
      this.glitch--;
      for (let i = 0; i < 3; i++) {
        const h = Math.max(2, Math.round((0.01 + Math.random() * 0.04) * H)), y = Math.floor(Math.random() * (H - h));
        const dx = Math.round((Math.random() - 0.5) * 0.06 * W);
        ctx.drawImage(this.canvas, 0, y, W, h, dx, y, W, h);
      }
    }
  }
  // -- text helpers ------------------------------------------------------------------------------------------------------------------
  font(ctx, px, bold = false) { ctx.font = `${bold ? "bold " : ""}${Math.round(px)}px verdana, System, sans-serif`; }

  /**
   * Blocky text: canvas text is always anti-aliased, so it is drawn small (size / TEXT_CELL px) on a scratch canvas, every pixel is made fully
   * on or off (no soft edges), and the sprite is scaled up by a whole number of screen pixels with smoothing off. Sprites are cached.
   */
  textSprite(s, size, color, bold, u) {
    const cell = Math.max(1, Math.round(u * TEXT_CELL));
    const fs = Math.max(5, Math.round(size * u / cell));
    const key = `${s}|${fs}|${bold ? 1 : 0}|${color}`;
    const cache = this.textCache || (this.textCache = new Map());
    let sp = cache.get(key);
    if (!sp) {
      const c = document.createElement("canvas"), g = c.getContext("2d", { willReadFrequently: true });
      g.font = `${bold ? "bold " : ""}${fs}px verdana, System, sans-serif`;
      const w = Math.ceil(g.measureText(s).width) + 2, h = Math.ceil(fs * 1.4) + 2;
      c.width = w; c.height = h;
      g.font = `${bold ? "bold " : ""}${fs}px verdana, System, sans-serif`;
      g.textAlign = "left"; g.textBaseline = "middle"; g.fillStyle = color;
      g.fillText(s, 1, h / 2);
      const img = g.getImageData(0, 0, w, h), d = img.data;
      let maxA = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > maxA) maxA = d[i];
      const half = maxA / 2;
      for (let i = 3; i < d.length; i += 4) d[i] = d[i] >= half ? maxA : 0;
      g.putImageData(img, 0, 0);
      sp = { c, w, h };
      if (cache.size > 300) cache.clear();
      cache.set(key, sp);
    }
    return { sp, cell };
  }

  text(ctx, s, x, y, { size = 11, color = GREEN, align = "left", bold = false, u = 1 } = {}) {
    const { sp, cell } = this.textSprite(s, size, color, bold, u);
    const dx = Math.round(x - (align === "center" ? sp.w / 2 : align === "right" ? sp.w - 1 : 1) * cell);
    const dy = Math.round(y - (sp.h / 2) * cell);
    const smooth = ctx.imageSmoothingEnabled;
    ctx.shadowBlur = 0;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(sp.c, dx, dy, sp.w * cell, sp.h * cell);
    ctx.imageSmoothingEnabled = smooth;
  }

  // -- the HUD -----------------------------------------------------------------------------------------------------------------------
  drawHud(ctx, W, H, u, sec) {
    ctx.save();
    ctx.lineWidth = 1.4 * u;
    ctx.strokeStyle = GREEN;
    ctx.fillStyle = GREEN;
    ctx.shadowBlur = 0;
    const cx = W / 2, cy = H / 2;
    const m = 22 * u;
    // the red miss line: from the point to hit (in the world, estimated PRED_HZ times a second) to where a round fired now would be then
    const pr = this.pred;
    const flh = (W / 2) / Math.tan(FOV_H / 2) * this.zoom;
    if (this.phase === "live" && pr.sample && pr.disp && !this.lockOn) {
      // searching (the drone is not in view, or not for LOCK_S yet): where the round would end up given how the mouse is moving
      let dx = flh * Math.tan(clamp(pr.sx, -1.2, 1.2)), dy = flh * Math.tan(clamp(pr.sy, -1.2, 1.2));
      const len = Math.hypot(dx, dy), lim = SEARCH_LINE_MAX * H;
      if (len > 1e-6) { const k = lim * Math.tanh(len / lim) / len; dx *= k; dy *= k; }
      ctx.save();
      ctx.strokeStyle = RED;
      ctx.lineWidth = Math.max(1, 1.1 * u);
      ctx.lineCap = "butt";
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + dx, cy + dy);
      ctx.stroke();
      ctx.restore();
    }
    if (this.phase === "live" && pr.sample && pr.disp && this.lockOn) {
      const fl = flh;
      const B = basis(this.yaw + this.kick.yaw, this.pitch + this.kick.pitch);
      // where a round fired along the aim now will be when the flight time is up, minus how far the target moves meanwhile: that is where the
      // round "hits" in the target's own frame. With the end of the line on the drone, the round and the drone meet (so: fire).
      const f = basis(this.yaw, this.pitch).f, d = MUZZLE_SPEED * pr.T;
      const hit = [f[0] * d - pr.disp[0], f[1] * d - 0.5 * GRAVITY * pr.T * pr.T - pr.disp[1], f[2] * d - pr.disp[2]];
      const e = this.project(hit, B, fl, W, H);
      if (e) {
        ctx.save();
        ctx.strokeStyle = RED;
        ctx.lineWidth = Math.max(1, 1.1 * u);
        ctx.lineCap = "butt";
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(e[0], e[1]);
        ctx.stroke();
        ctx.restore();
      }
    }
    // the red square on the drone once it has been in view for LOCK_S
    if (this.phase === "live" && this.lockBox) {
      const b = this.lockBox;
      const bj = pr.bj || [0, 0, 0];
      const bx = b.x + flh * bj[0], by = b.y + flh * bj[1];
      const half = Math.max(4 * u, b.half + flh * bj[2]);
      ctx.save();
      ctx.strokeStyle = RED;
      ctx.lineWidth = Math.max(1, 1.1 * u);
      ctx.strokeRect(bx - half, by - half, half * 2, half * 2);
      ctx.restore();
    }
    // reticle: four short red lines making a plus sign, the middle left empty
    ctx.save();
    ctx.strokeStyle = RED; ctx.lineWidth = Math.max(1, 0.9 * u); ctx.lineCap = "butt";
    ctx.beginPath();
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      ctx.moveTo(cx + dx * RETICLE_GAP * u, cy + dy * RETICLE_GAP * u); ctx.lineTo(cx + dx * (RETICLE_GAP + RETICLE_LEN) * u, cy + dy * (RETICLE_GAP + RETICLE_LEN) * u);
    }
    ctx.stroke();
    ctx.restore();

    // bearing ribbon along the top
    const rw = 300 * u, rx = cx - rw / 2, ry = 34 * u;
    const span = 36 * D2R;                                  // the ribbon shows this much of the circle
    ctx.save();
    ctx.beginPath(); ctx.rect(rx, ry - 14 * u, rw, 32 * u); ctx.clip();
    for (let d = Math.floor((this.yaw - span / 2) / D2R / 2) * 2; d <= (this.yaw + span / 2) / D2R + 2; d += 2) {
      const x = cx + ((d * D2R - this.yaw) / span) * rw;
      const major = ((d % 10) + 10) % 10 === 0;
      ctx.beginPath(); ctx.moveTo(x, ry); ctx.lineTo(x, ry + (major ? 9 : 5) * u); ctx.stroke();
      if (major) this.text(ctx, String(((d % 360) + 360) % 360).padStart(3, "0"), x, ry - 7 * u, { size: 9, align: "center", u });
    }
    ctx.restore();
    ctx.beginPath(); ctx.moveTo(cx, ry + 11 * u); ctx.lineTo(cx - 4 * u, ry + 17 * u); ctx.lineTo(cx + 4 * u, ry + 17 * u); ctx.closePath(); ctx.fill();

    // elevation ladder on the right
    const ex = W - 58 * u, eh = 200 * u, espan = 24 * D2R;
    ctx.save();
    ctx.beginPath(); ctx.rect(ex - 30 * u, cy - eh / 2, 60 * u, eh); ctx.clip();
    for (let d = Math.floor((this.pitch - espan / 2) / D2R); d <= (this.pitch + espan / 2) / D2R + 1; d++) {
      const y = cy - ((d * D2R - this.pitch) / espan) * eh;
      const major = d % 5 === 0;
      ctx.beginPath(); ctx.moveTo(ex, y); ctx.lineTo(ex - (major ? 12 : 6) * u, y); ctx.stroke();
      if (major) this.text(ctx, String(d), ex - 16 * u, y, { size: 9, align: "right", u });
    }
    ctx.restore();
    ctx.beginPath(); ctx.moveTo(ex + 3 * u, cy); ctx.lineTo(ex + 12 * u, cy - 5 * u); ctx.lineTo(ex + 12 * u, cy + 5 * u); ctx.closePath(); ctx.fill();

    if (this.hintMs > 0 && this.phase === "live") {
      ctx.globalAlpha = clamp(this.hintMs / 1500, 0, 1);
      this.text(ctx, "MOUSE  AIM      LMB  FIRE      WHEEL  ZOOM", cx, H - m - 8 * u, { size: 10, u, align: "center", color: "rgba(230,232,234,0.8)" });
      ctx.globalAlpha = 1;
    }

    ctx.restore();
  }

  // -- the radar ---------------------------------------------------------------------------------------------------------------------
  drawRadar(ctx, W, H, u, sec) {
    // drawn at its full size around the origin, then scaled down (RADAR_SCALE) into the bottom left corner; line widths and symbols get a boost
    const R = 98 * u, k = RADAR_SCALE, pad = 22 * u;
    const Rn = (R + 7 * u) * k, cxN = pad + Rn, cyN = H - pad - Rn;
    const cx = 0, cy = 0, iu = u * 1.9;
    const t = this.target;
    ctx.save();
    ctx.translate(cxN, cyN);
    ctx.scale(k, k);
    ctx.shadowBlur = 0;
    // panel
    ctx.fillStyle = "rgba(8,8,10,0.78)";
    ctx.beginPath(); ctx.arc(cx, cy, R + 7 * u, 0, TAU); ctx.fill();
    ctx.strokeStyle = GREEN; ctx.lineWidth = 1.6 * u * 1.8;
    ctx.beginPath(); ctx.arc(cx, cy, R + 7 * u, 0, TAU); ctx.stroke();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.clip();
    // rings every km, the cross
    ctx.strokeStyle = "rgba(200,204,208,0.28)"; ctx.lineWidth = 1 * u * 1.8;
    for (let i = 1; i <= 4; i++) { ctx.beginPath(); ctx.arc(cx, cy, R * i / 4, 0, TAU); ctx.stroke(); }
    ctx.beginPath(); ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy); ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R); ctx.stroke();
    // the camera's field of view: a cone from the middle (north is up, bearings clockwise)
    const fovNow = this.fov();
    const a0 = this.yaw - fovNow / 2 - Math.PI / 2, a1 = this.yaw + fovNow / 2 - Math.PI / 2;
    const cg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    cg.addColorStop(0, "rgba(215,218,222,0.55)"); cg.addColorStop(1, "rgba(215,218,222,0.12)");
    ctx.fillStyle = cg;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, R, a0, a1); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = "rgba(240,242,244,0.9)"; ctx.lineWidth = 1.2 * u * 1.8;
    ctx.beginPath(); ctx.moveTo(cx + Math.cos(a0) * R, cy + Math.sin(a0) * R); ctx.lineTo(cx, cy); ctx.lineTo(cx + Math.cos(a1) * R, cy + Math.sin(a1) * R); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(this.yaw - Math.PI / 2) * R, cy + Math.sin(this.yaw - Math.PI / 2) * R); ctx.stroke();
    // the sweep, with a trail
    // (it does not turn before the clock starts: it waits at north while "ready" and starts turning from there when the engagement goes live,
    // so the player gets no head start from a sweep that has been running unseen of the clock)
    if (this.phase === "ready" || this.sweepEpoch == null) this.sweepEpoch = sec;
    const sw = ((sec - this.sweepEpoch) / SWEEP_S) * TAU % TAU;
    for (let i = 0; i < 18; i++) {
      const a = sw - i * 0.045 - Math.PI / 2;
      ctx.strokeStyle = `rgba(200,204,208,${(0.5 * (1 - i / 18)).toFixed(3)})`;
      ctx.lineWidth = 2.2 * u * 1.8;
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); ctx.stroke();
    }
    this.drawRadarNoise(ctx, R, u, iu, sw, sec, H, W);
    // the target: blip, its heading, and whether it is above or below where the camera is looking
    // (like every contact it is only shown for a moment after the sweep has passed over it)
    const bearing = Math.atan2(t.pos[0], t.pos[2]);
    const since = (((sw - bearing) % TAU) + TAU) % TAU / TAU * SWEEP_S;       // seconds since the sweep passed over it
    const a = this.phase === "won" ? 1 : Math.min(1, REAL_BOOST * blipFade(since));       // (the kill flash is always shown)
    if ((t.alive && a >= 0.02 && this.phase !== "ready") || (this.phase === "won" && this.phaseMs < 500 && Math.floor(this.phaseMs / 80) % 2 === 0)) {
      const range = Math.hypot(t.pos[0], t.pos[2]);
      const bx = cx + t.pos[0] * (range > RADAR_RANGE ? R / range : R / RADAR_RANGE);
      const by = cy - t.pos[2] * (range > RADAR_RANGE ? R / range : R / RADAR_RANGE);
      // velocity tick: where it will be in 12 s
      const vs = R / RADAR_RANGE * 12;
      ctx.strokeStyle = `rgba(255,210,90,${(a * 0.8).toFixed(3)})`; ctx.lineWidth = 1.3 * u * 1.8;
      ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx + t.vel[0] * vs, by - t.vel[2] * vs); ctx.stroke();
      // one symbol: triangle up = above where the camera looks, triangle down = below it, diamond = about level with the view
      const el = Math.atan2(t.pos[1] - CAM_H, range);
      const dEl = el - this.pitch;
      const vhalf = Math.atan(Math.tan(this.fov() / 2) * (H / W));
      this.radarIcon = dEl > vhalf ? "up" : dEl < -vhalf ? "down" : "level";
      this.radarDel = dEl;
      ctx.shadowColor = AMBER; ctx.shadowBlur = 8 * u;
      this.drawBlip(ctx, bx, by, this.radarIcon, iu * 1.15, `rgba(255,210,90,${a.toFixed(3)})`);
      ctx.shadowBlur = 0;
    }
    ctx.restore();
    // N marker and the target read-out beside the radar
    this.text(ctx, "N", cxN, cyN - Rn - 6 * u, { size: 9, u, align: "center", color: "rgba(230,232,234,0.9)" });
    if (t.alive && this.phase === "live" && this.lockOn) {      // (only in stage 2: the drone is locked on)
      const range = Math.hypot(t.pos[0], t.pos[1] - CAM_H, t.pos[2]);
      const lx = cxN + Rn + 10 * u;
      const lines = [
        [`RNG ${String(Math.round(range)).padStart(4, " ")} M`, GREEN],
        [`ALT ${String(Math.round(t.pos[1])).padStart(4, " ")} M`, GREEN],
        [`SPD ${String(Math.round(Math.hypot(t.vel[0], t.vel[1], t.vel[2]) * 3.6)).padStart(4, " ")} KM/H`, GREEN],
      ];
      lines.forEach(([s, c], i) => this.text(ctx, s, lx, cyN - 12 * u + i * 13 * u, { size: 9, u, color: c }));
    }
  }

  /** A radar contact: a triangle pointing up (above the camera's view), down (below it) or a diamond (level), centred on (x, y). */
  drawBlip(ctx, x, y, kind, g, fill) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    if (kind === "up") { ctx.moveTo(x, y - 6 * g); ctx.lineTo(x + 5.5 * g, y + 4.5 * g); ctx.lineTo(x - 5.5 * g, y + 4.5 * g); }
    else if (kind === "down") { ctx.moveTo(x, y + 6 * g); ctx.lineTo(x + 5.5 * g, y - 4.5 * g); ctx.lineTo(x - 5.5 * g, y - 4.5 * g); }
    else { ctx.moveTo(x, y - 5 * g); ctx.lineTo(x + 4.5 * g, y); ctx.lineTo(x, y + 5 * g); ctx.lineTo(x - 4.5 * g, y); }
    ctx.closePath(); ctx.fill();
  }

  /** Noise and the other contacts (drawn under the real target, in the radar's own scaled space, clipped to the scope). */
  drawRadarNoise(ctx, R, u, iu, sw, sec, H, W) {
    const rs = R / RADAR_RANGE;
    const since = (az) => (((sw - az) % TAU) + TAU) % TAU / TAU * SWEEP_S;       // seconds since the sweep passed this bearing
    ctx.save();
    ctx.shadowBlur = 0;
    // specks: bright as the sweep passes, then fading; they jump to a new place on the next pass
    for (const c of this.clutter) {
      const s = since(c.az);
      if (s < c.lastSince - 0.001 && Math.random() < 0.7) { c.r = RADAR_RANGE * Math.pow(Math.random(), 1.5); c.az = (c.az + rand(-0.35, 0.35) + TAU) % TAU; c.a = rand(0.2, 0.5); c.s = rand(0.7, 1.5); }
      c.lastSince = s;
      const a = c.a * blipFade(s);
      if (a < 0.02) continue;
      ctx.fillStyle = `rgba(210,214,218,${a.toFixed(3)})`;
      const x = Math.sin(c.az) * c.r * rs, y = -Math.cos(c.az) * c.r * rs, z = c.s * iu;
      ctx.fillRect(x - z / 2, y - z / 2, z, z);
    }
    // the other contacts
    const vhalf = Math.atan(Math.tan(this.fov() / 2) * (H / W));
    this.viewVHalf = vhalf;
    for (const d of this.decoys) {
      const range = Math.hypot(d.pos[0], d.pos[2]);
      const bx = d.pos[0] * rs, by = -d.pos[2] * rs;
      const s = since(Math.atan2(d.pos[0], d.pos[2]));
      const flick = 0.78 + 0.22 * Math.sin(sec * (3 + d.flick * 6) + d.ph);
      const a = d.alpha * DECOY_DIM * flick * blipFade(s) * (d.found ? Math.max(0, 1 - d.foundS / FOUND_FADE_S) : 1);
      const edge = clamp((1.06 * RADAR_RANGE - range) / (0.1 * RADAR_RANGE), 0, 1);
      if (a * edge < 0.03) continue;
      const aa = a * edge;
      if (d.tick) {
        ctx.strokeStyle = `rgba(255,210,90,${(aa * 0.75).toFixed(3)})`; ctx.lineWidth = 1.1 * u * 1.8 * Math.max(0.6, d.size);
        ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx + d.vel[0] * rs * 12, by - d.vel[2] * rs * 12); ctx.stroke();
      }
      // one symbol: the shape says where it is against the camera's view (triangle up = above, triangle down = below, diamond = level)
      const dEl = Math.atan2(d.pos[1] - CAM_H, range) - this.pitch;
      this.drawBlip(ctx, bx, by, dEl > vhalf ? "up" : dEl < -vhalf ? "down" : "level", iu * 1.15 * d.size, `rgba(255,210,90,${aa.toFixed(3)})`);
    }
    ctx.restore();
  }

  // -- big messages ---------------------------------------------------------------------------------------------------------------------
  drawMessages(ctx, W, H, u, sec) {
    ctx.save();
    const cx = W / 2, cy = H / 2;
    if (this.phase === "ready") {
      // a solid red plate just as big as the text, white letters; a click arms the gun
      const label = "[ ARM ]", ts = this.textSprite(label, 22, "#ffffff", true, u), w = (ts.sp.w - 2) * ts.cell, ph = 9 * u, pv = 6 * u, h = 22 * u;
      ctx.fillStyle = RED;
      ctx.fillRect(cx - w / 2 - ph, cy + 64 * u - h / 2 - pv, w + 2 * ph, h + 2 * pv);
      this.text(ctx, label, cx, cy + 64 * u, { size: 22, u, align: "center", bold: true, color: "#ffffff" });
    }
    ctx.restore();
  }
}
