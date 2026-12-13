// Monument to Kim Jong Il - a bronze statue on a granite pedestal appears on the road ahead, and the game's policewoman tells you to get out
// and pay your respects. Stop in front of it and you do: a stick man with the Trollface for a head (stick-man.js) climbs out of the car, walks
// up to the monument, bows, walks back and gets in again (the car is held until he is back) and you may carry on. Drive past it, or into it, and it counts as an insult: the Police Chase begins.
//
// * One monument per activation, MON_MIN..MON_MAX units ahead along the track's waypoint path (so it works round bends), standing a little
//   off the middle of the road (random side), facing the oncoming car. It goes away once you are well past it.
// * The statue is a textured model (kim-statue-model.js, spawnTexProp from tools/carphysics.py); the steps, pedestal and the flowers in
//   front of it are flat-coloured boxes (spawnProp). They are written once and never moved.
// * "Stopping" = driving slower than STOP_SPEED within the zone in front of the pedestal (REACH units deep, ZONE_LAT either side of it).
//   Then the car is brought to a halt and held while the stick man does his walk (or for RESPECT_MS if he could not be loaded) and the pop-up says so. Nothing else is shown: the policewoman pop-up is
//   the effect's only message, as in the Military Checkpoint.
// * Disrespect = the car gets past the monument at speed (PASS_MARGIN beyond it), or runs into the pedestal (the car is put back where
//   it was and halted for a moment). The pop-up says the police are coming and the effect starts `police_chase` (police-chase.js), which runs
//   on its own from then on; this effect only keeps the monument standing until you are past it.
// * The engine fires `monument` events ({ result: "paid" | "disrespect", reason }). The test arena switches the hit and pass checks off
//   (the stop still works); nothing is done while the game is putting the car back on the track (isCarOut).

import { readPath, playerPose, locate, frameAt, worldAt, alongOf, latOf } from "../track.js";
import { loadStatue } from "./kim-statue-model.js";
import { loadHead, StickWalker, HEAD_WIDTH } from "./stick-man.js";

const PHYS = "chaosmod.CarPhysics";
const GUIDE_WARNING = 3;                      // RGuideWindow.WRONG: the policewoman holding up a warning
const GUIDE_FORWARD = 2;                      // ... and pointing the way on
const POLICE_CHASE = "police_chase";
const MON_MIN = 17000, MON_MAX = 21000;       // the monument is this far ahead (along the path)
const MON_LAT_MIN = -450, MON_LAT_MAX = 250;  // sideways from the path (+ = the player's left): near the middle of the road
const STATUE_H = 800;                         // game units (the player's car is ~300 long, 140 wide)
const STEP_W = 800, STEP_D = 680, STEP_H = 40;       // the bottom step
const PED_W = 600, PED_D = 500, PED_H = 210;          // the pedestal
const FLOWER_W = 150, FLOWER_D = 100, FLOWER_H = 45;  // a bunch of flowers in front of it (at the foot of the step)
const LIFT = 2;
const CAR_HALF_LEN = 110, CAR_HALF_WID = 72;  // the player's car, for hitting the monument
const REACH = 1900;                           // the zone to stop in reaches this far in front of the car's nose touching the step
const ZONE_LAT = 1000;                        // ... and this far either side of the monument's middle
const STOP_SPEED = 400;                       // units/s: slower than this in the zone is "stopped"
const PASS_MARGIN = 250;                      // it counts as driving past when the car is this far beyond the monument's far edge
const RESPECT_MS = 5500;                      // the car is held this long if the stick man is missing
const RESPECT_MAX_MS = 40000;                 // ... and never longer than this
const STAND_BACK = FLOWER_D + 20 + 45;        // the stick man bows this far in front of the step (just beyond the flowers)
const DOOR_OUT = CAR_HALF_WID + 40;           // he steps out this far from the middle of the car, on the side nearer the monument
const HALT_TAU_S = 0.15;                      // the car's speed dies away with this time constant
const HOLD_AFTER_MS = 700;                    // after this the car is held at 0
const BUMP_HALT_MS = 900;                     // held after running into it
const GUIDE_MS = 6500, GUIDE_END_MS = 3500;   // how long the first pop-up stays, the "carry on" / "disrespect" ones
const VIEW_DIST = 13000;                      // the statue is only drawn within this distance (each triangle costs frame time)
const JUMP = 1500;                            // the car moved further than this between two frames: it was put somewhere else
const DONE_BEHIND = 7000;                     // it goes away this far beyond the monument
const DROP_FAR = 40000;

const GRANITE = [0xb7b3aa, 0x8e8a84, 0x6e6b66];          // top, long sides, ends
const FLOWERS = [0xe8203c, 0xb01228, 0x8c0e20];

const rad2deg = 180 / Math.PI;
const rand = (lo, hi) => lo + Math.random() * (hi - lo);

let loading = null;                           // { model, error, head, headError } - shared by every activation
function ensureStatue() {
  if (loading) return loading;
  loading = { model: null, error: null, head: null, headError: null };
  loadStatue(STATUE_H).then((m) => { loading.model = m; }, (e) => { loading.error = e; console.warn("[chaos] statue:", e); });
  loadHead(HEAD_WIDTH).then((h) => { loading.head = h; }, (e) => { loading.headError = e; console.warn("[chaos] stick man:", e); });
  return loading;
}

/** Axis-aligned boxes (model space: x across, z along, nose / statue front at -z), flat colours (palette index per face kind). */
function buildBoxes(boxes) {
  const verts = [], tris = [];
  for (const { x, z, w, d, y0, y1 } of boxes) {
    const b = verts.length / 3;
    for (const y of [y0, y1]) for (const sz of [-1, 1]) for (const sx of [-1, 1]) verts.push(x + sx * w / 2, y + LIFT, z + sz * d / 2);
    // vertex index = (y1 ? 4 : 0) + (sz > 0 ? 2 : 0) + (sx > 0 ? 1 : 0); winding as in military-checkpoint.js
    const face = (a, c, e, f, col) => tris.push(b + a, b + c, b + e, col, b + a, b + e, b + f, col);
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

/** Spawns the statue and its pedestal at the spot `fr` (the path point) + MON_LAT sideways, facing the oncoming car. Returns false on failure. */
function spawnMonument(ctx, p, loc) {
  const { game, bridge, state } = ctx;
  const model = loading.model;
  const fr = frameAt(state.path, p, loc, rand(MON_MIN, MON_MAX));
  if (!fr) return false;
  state.fr = fr;
  state.lat = rand(MON_LAT_MIN, MON_LAT_MAX);
  const c = worldAt(fr, state.lat);

  const top = STEP_H + PED_H;
  const base = buildBoxes([
    { x: 0, z: 0, w: STEP_W, d: STEP_D, y0: 0, y1: STEP_H },
    { x: 0, z: 0, w: PED_W, d: PED_D, y0: STEP_H, y1: top },
  ]);
  // the statue stands on the pedestal
  const verts = model.verts.slice();
  for (let i = 1; i < verts.length; i += 3) verts[i] += top;

  const flowers = [];
  for (const x of [-230, 0, 230]) flowers.push({ x, z: -(STEP_D / 2 + FLOWER_D / 2 + 20), w: FLOWER_W, d: FLOWER_D, y0: 0, y1: FLOWER_H });
  const bunch = buildBoxes(flowers);

  const props = [];
  const nStatue = game.spawnTexProp(verts, model.uvs, model.tris, model.pix, model.w, model.h);
  if (nStatue < 0) { ctx.log?.("statue failed: " + game.getPhysics("lastError")); return false; }
  props.push(nStatue);
  for (const [m, pal] of [[base, GRANITE], [bunch, FLOWERS]]) {
    const n = game.spawnProp(m.verts, m.tris, pal);
    if (n >= 0) props.push(n);
  }
  state.props = props;
  state.gy = heightAt(ctx, c.x, c.z, 0);
  if (loading.head) {
    // the stick man, hidden until he is needed
    const w = new StickWalker(ctx, loading.head, (x, z) => (state.gy = heightAt(ctx, x, z, state.gy)));
    if (w.ok) state.walker = w; else { for (const n of w.propNumbers) game.dropProp(n); ctx.log?.("stick man failed"); }
  }
  // it faces the oncoming car: the opposite of the direction of travel
  const rot = Math.atan2(fr.sx, fr.sz) * rad2deg;
  const y = heightAt(ctx, c.x, c.z, 0);
  for (const n of props) {
    const m = `${PHYS}::props.${n}`;
    bridge.set(`${m}.x`, c.x);
    bridge.set(`${m}.z`, c.z);
    bridge.set(`${m}.y`, y);
    bridge.set(`${m}.rotationY`, rot);
  }
  return true;
}

/** Did the car's path from `a` to `b` run into the steps? */
function hitsMonument(state, a, b) {
  const len = Math.hypot(b.x - a.x, b.z - a.z);
  const steps = Math.max(1, Math.ceil(len / 40));
  for (let i = 0; i <= steps; i++) {
    const x = a.x + (b.x - a.x) * (i / steps), z = a.z + (b.z - a.z) * (i / steps);
    if (Math.abs(alongOf(state.fr, x, z)) < STEP_D / 2 + CAR_HALF_LEN &&
        Math.abs(latOf(state.fr, x, z) - state.lat) < STEP_W / 2 + CAR_HALF_WID) return true;
  }
  return false;
}

function say(ctx, direction, text, ms) {
  ctx.game.showGuide(direction, text);
  ctx.state.guideMs = ms;
}

/** The stick man gets out on the side of the car nearer the monument, walks to the front of the steps and bows towards the statue. */
function startWalk(ctx, p) {
  const { state } = ctx, fr = state.fr;
  const hl = Math.hypot(p.hx, p.hz) || 1;
  const left = [-p.hz / hl, p.hx / hl];                  // the car's left (+ lat as in worldAt)
  const back = STEP_D / 2 + STAND_BACK;
  const stand = worldAt({ x: fr.x - fr.sx * back, z: fr.z - fr.sz * back, sx: fr.sx, sz: fr.sz }, state.lat);
  const side = (stand.x - p.x) * left[0] + (stand.z - p.z) * left[1] < 0 ? -1 : 1;
  const at = (k) => [p.x + left[0] * side * k, p.z + left[1] * side * k];
  state.walker.start(at(20), at(DOOR_OUT), [stand.x, stand.z], [fr.sx, fr.sz]);
}

function disrespect(ctx, reason) {
  const { engine, state } = ctx;
  state.phase = "insulted";
  say(ctx, GUIDE_WARNING, "Disrespect!\rThe police are coming.", GUIDE_END_MS);
  ctx.log?.(`${reason}: police chase`);
  engine.dispatchEvent(new CustomEvent("monument", { detail: { result: "disrespect", reason } }));
  engine.trigger(POLICE_CHASE);
}

export default {
  id: "kim_monument",
  name: "Monument to Kim Jong Il",
  duration: 75,
  exclusive: "cutscene",     // never together with NOS Nitro or Flying american junk: queued (engine.js)
  stack: "queue",            // triggered again while it runs (or waits): another monument is queued, one after the other

  start(ctx) {
    const { state, game } = ctx;
    state.path = readPath(ctx);
    state.phase = "loading";               // loading -> armed -> respects -> paid, or armed -> insulted
    state.props = [];
    state.walker = null;
    state.fr = null;
    state.lat = 0;
    state.last = null;
    state.guideMs = 0;
    state.respectMs = 0;
    state.haltMs = 0;
    state.shown = true;
    ensureStatue();
    if (state.path.length < 4 || !game.isRacing()) {
      ctx.log?.("no road for a monument");
      state.phase = "none";                // tick() ends the effect (the engine only lists it after start() returns)
    }
  },

  tick(ctx, dtMs) {
    const { bridge, game, state } = ctx;
    if (state.phase === "none") { ctx.engine.stopEffect(ctx.effect.id); return; }
    if (!game.isRacing()) return;
    const p = playerPose(ctx);

    if (state.phase === "loading") {
      if (loading.error) { ctx.log?.("no statue: " + loading.error.message); ctx.engine.stopEffect(ctx.effect.id); return; }
      if (!loading.model || !(loading.head || loading.headError)) return;   // the models and their pictures are still loading
      if (!spawnMonument(ctx, p, locate(state.path, p))) {
        ctx.log?.("no room for a monument");
        ctx.engine.stopEffect(ctx.effect.id);
        return;
      }
      state.phase = "armed";
      say(ctx, GUIDE_WARNING, "Pay respects to\rKim Jong Il properly!", GUIDE_MS);
      ctx.engine.dispatchEvent(new CustomEvent("monument", { detail: { result: "appeared" } }));
    }

    if (state.guideMs > 0) {
      state.guideMs -= dtMs;
      if (state.guideMs <= 0 && state.phase !== "respects") game.hideGuide();
    }

    const speed = Math.hypot(p.vx, p.vz) * 12;           // units/s
    // while the game is putting the car back on the track (isCarOut) or if the car was moved somewhere else
    // nothing is hit or passed: don't count the jump, and leave the car alone
    const out = bridge.get(game.player("isCarOut")) === true;
    let last = state.last || p;
    const jumped = Math.hypot(p.x - last.x, p.z - last.z) > JUMP;
    state.last = { x: p.x, z: p.z };
    if (out || jumped) last = p;
    const fr = state.fr;
    const along = alongOf(fr, p.x, p.z), lat = latOf(fr, p.x, p.z) - state.lat;

    if (state.haltMs > 0) {                               // bumped into it: the car is held for a moment
      state.haltMs -= dtMs;
      if (!out) game.setPlayerVelocity(0, 0);
    }

    if (state.phase === "respects") {
      state.respectMs += dtMs;
      ctx.durationMs += dtMs;                              // the effect doesn't run out while you are at the monument
      const k = state.respectMs > HOLD_AFTER_MS ? 0 : Math.exp(-Math.min(dtMs, 100) / 1000 / HALT_TAU_S);
      if (!out) game.setPlayerVelocity(p.vx * k, p.vz * k);
      const finished = state.walker ? state.walker.update(dtMs) || state.respectMs >= RESPECT_MAX_MS : state.respectMs >= RESPECT_MS;
      if (finished) {
        state.walker?.hide();
        state.phase = "paid";
        say(ctx, GUIDE_FORWARD, "The leader approves.\rCarry on, citizen.", GUIDE_END_MS);
        ctx.log?.("respects paid");
        ctx.engine.dispatchEvent(new CustomEvent("monument", { detail: { result: "paid" } }));
      }
      return;
    }

    if (state.phase === "armed" && !out) {
      // in the zone in front of the steps and (nearly) stopped: you get out and pay your respects
      const zoneFar = -(STEP_D / 2 + CAR_HALF_LEN + REACH), zoneNear = STEP_D / 2;
      if (along > zoneFar && along < zoneNear && Math.abs(lat) < ZONE_LAT && speed < STOP_SPEED) {
        state.phase = "respects";
        state.respectMs = 0;
        say(ctx, GUIDE_WARNING, "Bow before \rthe supreme leader.", 1e9);
        if (state.walker) startWalk(ctx, p);
        ctx.log?.("paying respects");
        return;
      }
      if (hitsMonument(state, last, p)) {
        bridge.set(game.player("currState.loc.x"), last.x);        // back to where the car was before it ran into it
        bridge.set(game.player("currState.loc.z"), last.z);
        game.setPlayerVelocity(0, 0);
        state.haltMs = BUMP_HALT_MS;
        disrespect(ctx, "crashed");
      } else if (along > STEP_D / 2 + CAR_HALF_LEN + PASS_MARGIN) {
        disrespect(ctx, "drove past");
      }
    }

    // draw the monument only while it is near and not behind you
    const near = !(along > 2500) && Math.hypot(p.x - fr.x, p.z - fr.z) < VIEW_DIST;
    if (near !== state.shown) {
      state.shown = near;
      for (const n of state.props) bridge.set(`${PHYS}::props.${n}.visible`, near);
    }

    // gone once well past it (or far away); the guide is cleared with it
    if (state.phase === "paid" || state.phase === "insulted") {
      if (along > DONE_BEHIND || Math.hypot(p.x - fr.x, p.z - fr.z) > DROP_FAR) ctx.engine.stopEffect(ctx.effect.id);
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    if (state.phase === "respects" || state.guideMs > 0) game.hideGuide();
    for (const n of state.props || []) game.dropProp(n);
    for (const n of state.walker?.propNumbers || []) game.dropProp(n);
    state.props = [];
    state.walker = null;
  },
};
