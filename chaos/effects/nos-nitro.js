// NOS Nitro - a nitro button appears at the bottom left of the picture. Pressing Space (which is the nitro button's key for as long as
// it is there, not the horn) uses it, once:
//
//   1. game time stops (RGameClient.pause: cars, traffic and the race timer freeze; the game's sound is muted) and the first
//      cutscene (chaos/assets/nos_start.mp4) plays over the whole picture,
//   2. a dolly zoom: the lens widens a lot while the camera closes in on the car just enough to keep it (almost) the same size, so the
//      car stays in the middle of the picture and the world around it rushes away and stretches past the edges, as if the car were
//      shooting off (the parallax between the car and the scenery comes from the small camera move, the stretch from the lens).
//      It lasts as long as its sound (chaos/assets/nos_middle.wav, a build-up), and speeds up with it,
//   3. the second cutscene (chaos/assets/nos_end.mp4) plays,
//   4. where its picture ends (its last 4 frames are black) the game is back: time runs again and the car explodes (fireball, wheels
//      flying off, body gone, then back on the track like after an RPG hit) while the cutscene's sound plays out. That is one violation
//      ("penalty point", counted silently: no policewoman pop-up), and the effect is over.
// If Space is not pressed before the effect's time is up, the button just goes away and nothing happens.
//
// * Space: chaos/horn.js lets an effect claim a fresh Space press (`horn.claim`); a claimed press, its auto-repeats and its release
//   never reach the game, so there is no honk and no honk boost. Only the first press while the car is racing and the game is not
//   paused counts.
// * Pause: `game.setPaused(true)`. The engine's own timers freeze with it (the effect's tick does not run), so the sequence is driven
//   by the cutscenes' `ended` events and this file's own animation frame loop, not by tick().
// * Dolly zoom: chaosmod.CarPhysics camFov / camDolly (tools/carphysics.py, postCamera; game.setDollyZoom). Lens and camera are set
//   in the same frame, so the car's size doesn't wobble; works on a paused game (which keeps the high frame rate meanwhile).
//   Camera3D.zoom can't be used: the game projects through its own fixed matrix (ProjectUV), which camFov scales. Skipped in First Person.
// * Explosion: the shared code of the RPG hit (rocket-fx.js: fireball, blowUpCar, wreckStep).
// Needs the SWF patched with camFov / camDolly (python tools/patch.py).

import { sounds } from "../sound.js";
import { horn } from "../horn.js";
import { playerPose } from "../track.js";
import { spawnFx, dropFx, updatePuffs, stepExplosion, fireball, blowUpCar, wreckStep, endWreck, heightAt } from "./rocket-fx.js";

const ID = "nos_nitro";
const ASSETS = {
  button: new URL("../assets/nos_button.png", import.meta.url).href,
  start: new URL("../assets/nos_start.mp4", import.meta.url).href,
  end: new URL("../assets/nos_end.mp4", import.meta.url).href,
};

const DURATION_S = 30;               // how long the button stays if Space is not pressed
const BUTTON_LEFT = 5, BUTTON_BOTTOM = 4, BUTTON_SIZE = 12;   // % of the picture's width / height / width (clear of the fullscreen button)
const MIDDLE_SOUND = "nos_middle";   // chaos/assets/nos_middle.wav: the dolly zoom's sound; the zoom lasts as long as it
const ZOOM_MS = 4350;                // (its length, until the decoded clip says otherwise)
const ZOOM_POWER = 2;                // the zoom's progress = time ^ this: it speeds up with the sound's build-up
const END_PICTURE_S = 85 / 24;       // nos_end.mp4 is black from frame 85 (of 89, 24 fps): the game comes back there
const FOV_END = 0.4;                 // the lens at the end of it (scale of the picture: 0.4 = the distance looks 2.5x as far)
const CAR_END = 0.85;                // the size of the car's rear on screen at the end of it (1 = it doesn't change at all)
const CAR_REAR = 110;                // the car's rear, in front of its middle: what keeps its size (near things grow fastest as the camera closes in)
const MIN_REAR_DIST = 60;
const CAM_RESET_VIDEO_S = 0.25;      // the camera is put back this far into the second cutscene (which hides it by then)
const BLAST = 1.7;                   // fireball size (the same as an RPG hit on a car: the camera sits ~450 back, a bigger one is clipped by it)
const BOOM_GAIN = 1.4;
const BOOM_MAX_MS = 6000;
const STALL_MS = 5000;               // a cutscene that has not moved for this long is skipped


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

function makeVideo(stage, src) {
  const v = document.createElement("video");
  v.src = src;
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

const gamePlayer = () => document.querySelector("#stage ruffle-player, ruffle-player");

// -- the sequence --------------------------------------------------------------------------------------------------------------------
/** How far (horizontally) the chase camera is from the car's middle now. */
function cameraDistance(ctx) {
  const { bridge, game } = ctx;
  const n = (path) => bridge.num(path, NaN);
  const d = Math.hypot(n(game.client("m_View.camera.x")) - n(game.player("currState.loc.x")),
    n(game.client("m_View.camera.z")) - n(game.player("currState.loc.z")));
  return Number.isFinite(d) && d > 1 ? d : 450;
}

/**
 * The dolly zoom at `e` (0 = normal view, 1 = its end): the lens widens, and the camera closes in on the car so that the car's rear
 * keeps (almost) its size: something at distance r looks (lens scale / r) big, so the rear's distance goes from r0 to fov * r0 / size.
 */
function dollyZoom(ctx, e) {
  const { state } = ctx;
  const fov = 1 - (1 - FOV_END) * e;
  const size = 1 - (1 - CAR_END) * e;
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

/**
 * Plays a cutscene over the picture; `done()` runs once when it has ended (or cannot play, or stalls), or when state.finishCut() is
 * called (its picture is over before its sound).
 */
function playCutscene(ctx, v, done) {
  const { state } = ctx;
  let finished = false, last = -1, lastMove = performance.now();
  const finish = () => {
    if (finished) return;
    finished = true;
    clearInterval(state.watch);
    v.onended = v.onerror = null;
    if (state.finishCut === finish) state.finishCut = null;
    done();
  };
  state.finishCut = finish;
  state.cutscene = v;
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

function hideCutscene(ctx, v) {
  if (!v) return;
  v.onended = null;
  v.pause();
  v.style.display = "none";
  v.style.opacity = "";
  if (ctx.state.cutscene === v) ctx.state.cutscene = null;
}

/** The cutscene's picture goes (the game shows through) but its sound plays to the end. */
function hidePicture(ctx, v) {
  if (!v) return;
  if (v.paused || v.ended) { hideCutscene(ctx, v); return; }
  v.style.opacity = "0";                         // (not display: none, so nothing can decide a hidden video may stop)
  v.onended = () => hideCutscene(ctx, v);
  if (ctx.state.cutscene === v) ctx.state.cutscene = null;
}

function startZoom(ctx) {
  const { state } = ctx;
  const fpv = ctx.engine.active.some((a) => a.effect.id === "first_person");
  if (fpv) { hideCutscene(ctx, state.vids.start); startOutro(ctx); return; }   // (the camera is the first-person effect's)
  state.phase = "zoom";
  state.phaseMs = 0;
  state.camDist = cameraDistance(ctx);           // (the game is paused: the camera stays where it is)
  dollyZoom(ctx, 0.0001);                        // (not exactly 0: the paused game keeps the high frame rate)
  state.middle = sounds.play(MIDDLE_SOUND);
  // the cutscene's last frame stays up until the game has drawn a frame with the new camera
  setTimeout(() => hideCutscene(ctx, state.vids.start), 50);
}

function startOutro(ctx) {
  const { state } = ctx;
  state.phase = "outro";
  state.phaseMs = 0;
  playCutscene(ctx, state.vids.end, () => boom(ctx));
}

/** Time runs again and the car explodes. */
function boom(ctx) {
  const { game, state } = ctx;
  if (state.phase === "boom" || state.phase === "done") return;
  state.phase = "boom";
  state.phaseMs = 0;
  hidePicture(ctx, state.vids.end);              // (its last frames are black: the game is back while its sound plays out)
  resetCamera(ctx);
  unfreeze(ctx);
  ctx.durationMs = Math.max(ctx.durationMs, ctx.elapsedMs + BOOM_MAX_MS);
  ctx.remainingMs = ctx.durationMs - ctx.elapsedMs;
  const p = playerPose(ctx);
  const gy = heightAt(ctx, p.x, p.z);
  if (state.fxOk) {
    fireball(ctx, p.x, gy + 70, p.z, BLAST);
    blowUpCar(ctx, p);
  } else {
    game.setCarVisible(false);                   // (the effect meshes could not be made: no fireball, but the car is still lost)
    state.wreck = { ms: 0, crash: null };
  }
  sounds.play("rpg_explosion", { gain: BOOM_GAIN });
  ctx.engine.violations.reportSilent("nos");      // (the penalty point counts, but the policewoman's pop-up is not shown)
  ctx.log?.("boom");
}

function freeze(ctx) {
  const { game, state } = ctx;
  game.setPaused(true);
  state.paused = game.isPaused();
  if (state.paused) {
    const pl = gamePlayer();
    if (pl && state.volume == null) { state.volume = pl.volume; pl.volume = 0; }
  }
  return state.paused;
}

function unfreeze(ctx) {
  const { game, state } = ctx;
  if (state.paused) game.setPaused(false);
  state.paused = false;
  if (state.volume != null) {
    const pl = gamePlayer();
    if (pl) pl.volume = state.volume;
    state.volume = null;
  }
}

/** Space was pressed (called by horn.js on a fresh press): true = the press is the nitro's (and so is not the horn). */
function press(ctx) {
  const { game, state } = ctx;
  if (state.phase !== "armed") return state.phase !== "done";    // (the nitro is used: the key stays quiet until the explosion is over)
  try {
    if (!game.isRacing() || game.isPaused()) return false;
    if (!freeze(ctx)) return false;
  } catch (e) { return false; }
  state.phase = "intro";
  state.phaseMs = 0;
  // the effect's own clock stands still while time does; leave it enough to run the explosion afterwards
  ctx.durationMs = Math.max(ctx.durationMs, ctx.elapsedMs + BOOM_MAX_MS);
  ctx.remainingMs = ctx.durationMs - ctx.elapsedMs;
  state.fxOk = spawnFx(ctx, [], undefined, 14);
  if (!state.fxOk) ctx.log?.("effect meshes failed: " + game.getPhysics("lastError"));
  const b = state.button;
  if (b) { b.style.animation = "nos-press .25s ease-in forwards"; setTimeout(() => b.remove(), 300); }
  playCutscene(ctx, state.vids.start, () => startZoom(ctx));    // (inside the key press: the browser lets the cutscene have sound)
  ctx.log?.("nitro!");
  return true;
}

/** One animation frame of the sequence; runs from start() to stop(), also while the game (and so the engine's tick) is stopped. */
function frame(ctx, now) {
  const { state, game } = ctx;
  state.raf = requestAnimationFrame((t) => frame(ctx, t));
  const dt = Math.min(100, Math.max(0, now - state.last));
  state.last = now;
  state.phaseMs += dt;
  try {
    if (state.phase === "zoom") {
      const t = Math.min(1, state.phaseMs / state.zoomMs);
      dollyZoom(ctx, Math.max(0.0001, Math.pow(t, ZOOM_POWER)));
      if (t >= 1) startOutro(ctx);
    } else if (state.phase === "outro") {
      const v = state.cutscene;
      if (state.camMoved && v && v.currentTime > CAM_RESET_VIDEO_S) resetCamera(ctx);
      if (v === state.vids.end && v.currentTime >= END_PICTURE_S) state.finishCut?.();   // (black from here: the game is back)
    } else if (state.phase === "boom") {
      boomFrame(ctx, dt);
    }
  } catch (err) {
    console.error("[chaos] nos_nitro frame failed:", err);
  }
}

function boomFrame(ctx, dt) {
  const { bridge, game, state } = ctx;
  const p = playerPose(ctx);
  const out = bridge.get(game.player("isCarOut")) === true;
  if (state.fxOk) { updatePuffs(ctx, dt); stepExplosion(ctx, dt); }
  if (state.wreck) {
    if (state.wreck.crash) wreckStep(ctx, dt, p, out);
    else {                                        // (no effect meshes: a plain wreck)
      state.wreck.ms += dt;
      game.setCarVisible(false);
      if (state.wreck.ms >= 2200) endWreck(ctx);
    }
  }
  state.crash?.tick(dt);
  const puffsLeft = state.fx?.puffs.some((q) => q.age < q.life);
  if ((!state.wreck && !state.explo && !puffsLeft && !state.crash?.flyers.length) || state.phaseMs > BOOM_MAX_MS) {
    state.phase = "done";
    ctx.engine.stopEffect(ID);
  }
}

export default {
  id: ID,
  name: "NOS Nitro",
  duration: DURATION_S,
  exclusive: "cutscene",     // never together with the Monument or Flying american junk: queued (engine.js)

  start(ctx) {
    const { state } = ctx;
    const stage = stageEl();
    Object.assign(state, {
      phase: "armed", phaseMs: 0, last: performance.now(), paused: false, volume: null, camMoved: false,
      cutscene: null, finishCut: null, watch: 0, raf: 0, fx: null, fxOk: false, wreck: null, crash: null, explo: null, gy: 0,
      middle: null, zoomMs: ZOOM_MS,
    });
    sounds.load(MIDDLE_SOUND).then((buf) => { if (buf?.duration > 0.5) state.zoomMs = buf.duration * 1000; });
    state.style = document.createElement("style");
    state.style.textContent = STYLE;
    document.head.appendChild(state.style);
    state.button = makeButton(stage);
    state.vids = { start: makeVideo(stage, ASSETS.start), end: makeVideo(stage, ASSETS.end) };
    sounds.load("rpg_explosion");
    state.claim = () => press(ctx);
    horn.claim = state.claim;
    state.raf = requestAnimationFrame((t) => { state.last = t; frame(ctx, t); });
  },

  // (does not run while the game is paused, i.e. from the press to the explosion)
  tick(ctx) {
    const { state } = ctx;
    if (state.phase === "boom") {                // the explosion plays out after the timer's end if need be
      ctx.durationMs = Math.max(ctx.durationMs, ctx.elapsedMs + 1500);
      ctx.remainingMs = ctx.durationMs - ctx.elapsedMs;
    }
  },

  stop(ctx) {
    const { state } = ctx;
    cancelAnimationFrame(state.raf);
    clearInterval(state.watch);
    state.middle?.stop();
    if (horn.claim === state.claim) horn.claim = null;
    for (const v of Object.values(state.vids || {})) { v.onended = v.onerror = null; v.pause(); v.removeAttribute("src"); v.load(); v.remove(); }
    state.button?.remove();
    state.style?.remove();
    resetCamera(ctx);
    unfreeze(ctx);
    endWreck(ctx);
    state.crash?.finish();
    dropFx(ctx);
  },
};
