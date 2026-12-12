// Military Checkpoint - one checkpoint is set up on the road ahead of you.
//
// * A police van stands on the right-hand verge and rows of grey barriers cross the road, each row closed
//   except for a gap, and the gaps alternate left and right of the road's middle: a slalom. At full speed it can be driven
//   through (that takes precise steering), anything slower is stopped by the soldiers.
// * Being "stopped" means: you are driving slower than FULL_SPEED_SHARE of the car's top speed when you reach
//   the stop line before the first row or one of the later rows, or you hit a barrier. Either way the car is
//   forced to a halt (braked hard, held at zero from 0.7 s). 1.5 s after the stop begins, always, the cutscene chaos/assets/coolface.mp4 plays over the
//   whole picture (the only message of this effect; no policewoman pop-up) while the game and the race time run
//   on and the car is held still. When it has ended the barriers are opened and you can drive on.
// * Only one checkpoint per activation; it appears SPAWN_MIN..SPAWN_MAX units ahead along the track's
//   waypoint path (so it works round bends) and goes away once you are well past it.
// * The barriers are flat-coloured meshes from chaosmod.CarPhysics.spawnProp(), the van is a textured model
//   from spawnTexProp() (tools/carphysics.py; needs a rebuilt PYracer_chaos.swf). The hit check is done here:
//   the car's path since the last frame is sampled against the barriers (it moves up to 300 units a tick).
//   Test arena switches the checks off.

import { readPath, playerPose, locate, frameAt, worldAt, alongOf, latOf } from "../track.js";
import { buildVan, loadVanPixels } from "./police-van-model.js";

const PHYS = "chaosmod.CarPhysics";
const CUTSCENE = new URL("../assets/coolface.mp4", import.meta.url).href;
const STALL_MS = 5000;                        // a cutscene that has not moved for this long is skipped
const SPAWN_MIN = 17000, SPAWN_MAX = 21000;   // first row this far ahead (along the path)
const ROWS = 4;
const ROW_SPACING = 4600;                     // along the road, between rows
const STOP_LINE = 900;                        // the speed check for the first row is this far before it
const CHECK_BEFORE = 350;                     // ... and for the later rows this far before them
// Lateral edges of the road, measured from the path (+ = the player's left), see heavy-traffic.js.
const ROAD_LO = -1350, ROAD_HI = 1250;
const FENCE = 260;                            // the rows run on this far beyond the road edges
const GAP = 760;                              // width of the opening in each row (the car is ~140 wide)
// The openings alternate between these two sideways positions (centres), a little right and a little left of
// the road's middle: far enough apart that driving straight on hits a barrier in every row, close enough to
// be reached at full speed (the car turns at roughly 0.5 rad/s, so a row spacing of 4600 = 1.3 s is needed).
const GAP_CENTERS = [-540, 440];
const BLOCK = 300, BLOCK_PITCH = 312;         // one concrete block: length across the road, spacing
const DEPTH = 130, HEIGHT = 110;              // block thickness (along the road) and height
const LIFT = 2;
const CAR_HALF_LEN = 110, CAR_HALF_WID = 72;  // the player's car, for hitting barriers
const FULL_SPEED_SHARE = 0.92;                // "full speed" = this share of the car's top speed (m_MaxVel)
const HALT_TAU_S = 0.15;                      // braking: the car's speed dies away with this time constant ...
const BRAKE_FULL_MS = 700;                    // ... and after this long it is held at zero
const STOP_MS = 1500;                         // the cutscene starts this long after the stop begins, always: the player sees the car stop
const JUMP = 1500;                          // the car moved further than this between two frames: it was put somewhere else
const DONE_BEHIND = 6000;                     // the checkpoint goes away this far past the last row
const DROP_FAR = 40000;
const VAN_LAT = -1500;                        // van: sideways from the path (on the verge right of the road edge)
const VAN_ALONG = 0.5;                        // ... and this share of ROW_SPACING past the first row

// blocks: top, long sides, ends
const PALETTE = [0xa4a4a1, 0x85857f, 0x6a6a66, 0x4d4d4a];

const rad2deg = 180 / Math.PI;

let vanPixels = null;                         // { w, h, pix } once the picture has loaded
let vanLoading = null;
function ensureVanPixels() {
  if (vanPixels || vanLoading) return;
  vanLoading = loadVanPixels().then((p) => { vanPixels = p; }, (e) => { console.warn("[chaos] police van picture:", e); })
    .finally(() => { vanLoading = null; });
}

/** A row of identical concrete blocks side by side along model x, centred on the origin. */
function buildRow(length) {
  const n = Math.max(1, Math.round(length / BLOCK_PITCH));
  const verts = [], tris = [];
  const hx = BLOCK / 2, hz = DEPTH / 2;
  for (let i = 0; i < n; i++) {
    const cx = (i - (n - 1) / 2) * BLOCK_PITCH;
    const b = verts.length / 3;
    for (const y of [0, HEIGHT]) for (const sz of [-1, 1]) for (const sx of [-1, 1]) verts.push(cx + sx * hx, y + LIFT, sz * hz);
    // vertex index = (y ? 4 : 0) + (sz > 0 ? 2 : 0) + (sx > 0 ? 1 : 0)
    const face = (a, c, d, e, col) => tris.push(b + a, b + c, b + d, col, b + a, b + d, b + e, col);
    face(4, 5, 7, 6, 0);       // top
    face(0, 1, 5, 4, 1);       // -z side
    face(2, 3, 7, 6, 1);       // +z side
    face(0, 2, 6, 4, 2);       // -x end
    face(1, 3, 7, 5, 2);       // +x end
  }
  return { verts, tris };
}

function heightAt(ctx, x, z, fallback) {
  const y = ctx.bridge.call(ctx.game.client("m_Terrain.GetHeightInfo"), [x, z]);
  return typeof y === "number" ? y : fallback;
}

function place(ctx, n, x, z, fr, yFallback = 0) {
  const { bridge } = ctx;
  const m = `${PHYS}::props.${n}`;
  bridge.set(`${m}.x`, x);
  bridge.set(`${m}.z`, z);
  bridge.set(`${m}.y`, heightAt(ctx, x, z, yFallback));
  bridge.set(`${m}.rotationY`, Math.atan2(-fr.sx, -fr.sz) * rad2deg);
}

function spawnCheckpoint(ctx) {
  const { game, state } = ctx;
  const p = playerPose(ctx);
  const loc = locate(state.path, p);
  const first = SPAWN_MIN + Math.random() * (SPAWN_MAX - SPAWN_MIN);
  let side = Math.random() < 0.5 ? 0 : 1;
  state.rows = [];
  for (let k = 0; k < ROWS; k++) {
    const fr = frameAt(state.path, p, loc, first + k * ROW_SPACING);
    if (!fr) break;
    // the barrier covers the road except for the opening: two pieces, one each side of it
    const gapLo = GAP_CENTERS[side] - GAP / 2, gapHi = GAP_CENTERS[side] + GAP / 2;
    const pieces = [[ROAD_LO - FENCE, gapLo], [gapHi, ROAD_HI + FENCE]];
    const row = { ns: [], fr, pieces, gapLo, gapHi, gapCenter: GAP_CENTERS[side], checked: false, passed: false };
    for (const [lo, hi] of pieces) {
      const model = buildRow(hi - lo);
      const n = game.spawnProp(model.verts, model.tris, PALETTE);
      if (n < 0) { ctx.log?.("barrier failed: " + game.getPhysics("lastError")); break; }
      const c = worldAt(fr, (lo + hi) / 2);
      place(ctx, n, c.x, c.z, fr);
      row.ns.push(n);
    }
    state.rows.push(row);
    side = 1 - side;
  }
  if (!state.rows.length) return false;
  const mid = frameAt(state.path, p, loc, first + ROW_SPACING * VAN_ALONG);
  state.vanFrame = mid;
  return true;
}

function spawnVan(ctx) {
  const { game, state } = ctx;
  const fr = state.vanFrame;
  if (!fr || state.van != null || !vanPixels) return;
  const model = buildVan();
  const n = game.spawnTexProp(model.verts, model.uvs, model.tris, vanPixels.pix, vanPixels.w, vanPixels.h);
  if (n < 0) { ctx.log?.("police van failed: " + game.getPhysics("lastError")); state.van = -1; return; }
  const c = worldAt(fr, VAN_LAT);
  place(ctx, n, c.x, c.z, fr);
  state.van = n;
}

/** Did the car's path from `a` to `b` run into this row? */
function hitsRow(row, a, b) {
  const len = Math.hypot(b.x - a.x, b.z - a.z);
  const steps = Math.max(1, Math.ceil(len / 40));
  for (let i = 0; i <= steps; i++) {
    const x = a.x + (b.x - a.x) * (i / steps), z = a.z + (b.z - a.z) * (i / steps);
    if (Math.abs(alongOf(row.fr, x, z)) > DEPTH / 2 + CAR_HALF_LEN) continue;
    const lat = latOf(row.fr, x, z);
    for (const [lo, hi] of row.pieces) if (lat > lo - CAR_HALF_WID && lat < hi + CAR_HALF_WID) return true;
  }
  return false;
}

function setRowsVisible(ctx, visible) {
  for (const r of ctx.state.rows) for (const n of r.ns) ctx.bridge.set(`${PHYS}::props.${n}.visible`, visible);
}

// -- the cutscene --------------------------------------------------------------------------------------------------------------------
const gamePlayer = () => document.querySelector("#stage ruffle-player, ruffle-player");

function makeVideo() {
  const stage = document.getElementById("stage") || document.body;
  const v = document.createElement("video");
  v.src = CUTSCENE;
  v.preload = "auto";
  v.playsInline = true;
  v.disablePictureInPicture = true;
  Object.assign(v.style, {
    position: stage === document.body ? "fixed" : "absolute", inset: "0", width: "100%", height: "100%", objectFit: "cover",
    background: "#000", display: "none", pointerEvents: "none", zIndex: "7",
  });
  stage.appendChild(v);
  v.load();
  return v;
}

/** The game's own sound is muted while the cutscene plays (it has its own). The game itself runs on: the race time too. */
function muteGame(ctx) {
  const { state } = ctx;
  const pl = gamePlayer();
  if (pl && state.volume == null) { state.volume = pl.volume; pl.volume = 0; }
}

function unmuteGame(ctx) {
  const { state } = ctx;
  if (state.volume != null) {
    const pl = gamePlayer();
    if (pl) pl.volume = state.volume;
    state.volume = null;
  }
}

/** Plays the cutscene over the picture; `done()` runs once when it has ended (or cannot play, or stalls). */
function playCutscene(ctx, done) {
  const { state } = ctx;
  const v = state.video;
  if (!v) { done(); return; }
  let finished = false, last = -1, lastMove = performance.now();
  const finish = () => {
    if (finished) return;
    finished = true;
    clearInterval(state.watch);
    v.onended = v.onerror = null;
    v.pause();
    v.style.display = "none";
    done();
  };
  v.onended = finish;
  v.onerror = finish;
  v.style.display = "block";
  try { v.currentTime = 0; } catch (e) { /* not loaded yet */ }
  state.watch = setInterval(() => {
    if (v.currentTime !== last) { last = v.currentTime; lastMove = performance.now(); } else if (performance.now() - lastMove > STALL_MS) finish();
  }, 500);
  const p = v.play();
  if (p?.catch) p.catch(() => { v.muted = true; v.play().catch(finish); });     // (sound not allowed: picture only)
}

/** The car is forced to stop (phase "stopping"); the cutscene starts once it stands. */
function beginCheck(ctx, reason, p, last) {
  const { engine, game, state } = ctx;
  state.phase = "stopping";
  state.check = { reason, ms: 0 };
  if (reason === "barrier" && last) {
    // back to where the car was before it ran into the barrier
    ctx.bridge.set(game.player("currState.loc.x"), last.x);
    ctx.bridge.set(game.player("currState.loc.z"), last.z);
  }
  ctx.log?.(`${reason}: stopping`);
  engine.dispatchEvent(new CustomEvent("checkpoint", { detail: { result: "checked", reason } }));
}

/** The car stands: the cutscene plays over the picture while the race goes on, and the car is held until it has ended. */
function startCutscene(ctx) {
  const { state } = ctx;
  state.phase = "check";
  muteGame(ctx);
  playCutscene(ctx, () => finishCheck(ctx));
  ctx.log?.("cutscene");
}

function finishCheck(ctx) {
  const { state } = ctx;
  if (state.phase !== "check") return;
  state.phase = "open";
  state.openMs = 0;
  setRowsVisible(ctx, false);           // the soldiers move the barriers away
  unmuteGame(ctx);
}

export default {
  id: "military_checkpoint",
  name: "Military Checkpoint",
  duration: 60,
  exclusive: "cutscene",     // never together with the Monument, NOS Nitro or Flying american junk: queued (engine.js)

  start(ctx) {
    const { state } = ctx;
    state.video = makeVideo();
    state.watch = 0;
    state.volume = null;
    state.path = readPath(ctx);
    state.rows = [];
    state.vanFrame = null;
    state.van = null;
    state.phase = "armed";               // armed -> stopping -> check -> open, or armed -> passed
    state.last = null;
    state.check = null;
    state.openMs = 0;
    ensureVanPixels();
    if (state.path.length < 4 || !ctx.game.isRacing() || !spawnCheckpoint(ctx)) {
      ctx.log?.("no room for a checkpoint");
      state.phase = "none";               // tick() ends the effect (the engine only lists it after start() returns)
    }
  },

  tick(ctx, dtMs) {
    const { game, state } = ctx;
    if (state.phase === "none") { ctx.engine.stopEffect(ctx.effect.id); return; }
    if (!game.isRacing()) return;
    spawnVan(ctx);
    const p = playerPose(ctx);
    const speed = Math.hypot(p.vx, p.vz) * 12;           // units/s
    // while the game is putting the car back on the track (isCarOut) or if the car was moved somewhere else
    // there is no driving through anything: don't count the jump as a hit, and leave the car alone
    const out = ctx.bridge.get(game.player("isCarOut")) === true;
    let last = state.last || p;
    const jumped = Math.hypot(p.x - last.x, p.z - last.z) > JUMP;
    state.last = { x: p.x, z: p.z };
    if (out || jumped) last = p;

    if (state.phase === "stopping" || state.phase === "check") {
      const c = state.check;
      c.ms += dtMs;
      ctx.durationMs += dtMs;                              // the effect doesn't run out in the middle of a check
      if (!out) {
        // brake hard, then hold: (a held throttle accelerates the car again between two writes, so keep writing)
        const k = c.ms > BRAKE_FULL_MS ? 0 : Math.exp(-Math.min(dtMs, 100) / 1000 / HALT_TAU_S);
        game.setPlayerVelocity(p.vx * k, p.vz * k);
      }
      if (state.phase === "stopping" && c.ms >= STOP_MS) startCutscene(ctx);
      return;
    }

    if (state.phase === "armed" && !out) {
      const top = ctx.bridge.num(game.player("m_MaxVel"), 300) * 12;
      for (let i = 0; i < state.rows.length; i++) {
        const row = state.rows[i];
        if (hitsRow(row, last, p)) {
          state.hit = { row: i, along: Math.round(alongOf(row.fr, p.x, p.z)), lat: Math.round(latOf(row.fr, p.x, p.z)), gap: [row.gapLo, row.gapHi] };
          beginCheck(ctx, "barrier", p, last);
          return;
        }
        // speed check on the way in
        if (!row.checked) {
          const line = -(i === 0 ? STOP_LINE : CHECK_BEFORE);
          const a0 = alongOf(row.fr, last.x, last.z), a1 = alongOf(row.fr, p.x, p.z);
          if (a0 < line && a1 >= line && Math.abs(latOf(row.fr, p.x, p.z)) < 2500) {
            row.checked = true;
            if (speed < top * FULL_SPEED_SHARE) { beginCheck(ctx, "speed", p, last); return; }
          }
        }
        if (!row.passed && alongOf(row.fr, p.x, p.z) > DEPTH / 2 + CAR_HALF_LEN) row.passed = true;
      }
      if (state.rows.every((r) => r.passed)) {
        state.phase = "passed";
        ctx.engine.dispatchEvent(new CustomEvent("checkpoint", { detail: { result: "passed" } }));
      }
    }

    // gone once well past it (or far away)
    const lastRow = state.rows[state.rows.length - 1];
    if (lastRow && (state.phase === "passed" || state.phase === "open")) {
      const gone = alongOf(lastRow.fr, p.x, p.z) > DONE_BEHIND || Math.hypot(p.x - lastRow.fr.x, p.z - lastRow.fr.z) > DROP_FAR;
      if (gone) ctx.engine.stopEffect(ctx.effect.id);
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    clearInterval(state.watch);
    const v = state.video;
    if (v) { v.onended = v.onerror = null; v.pause(); v.removeAttribute("src"); v.load(); v.remove(); }
    state.video = null;
    unmuteGame(ctx);
    for (const r of state.rows || []) for (const n of r.ns) game.dropProp(n);
    if (state.van != null && state.van >= 0) game.dropProp(state.van);
    state.rows = [];
    state.van = null;
  },
};
