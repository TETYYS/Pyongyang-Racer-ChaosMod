// Military Checkpoint - one checkpoint is set up on the road ahead of you.
//
// * A police van stands on the right-hand verge and rows of grey barriers cross the road, each row closed except for a gap, and the gaps
//   alternate left and right of the road's middle: a slalom. The barriers are just an obstacle: nobody stops you. Driving into one puts the
//   car back where it was and holds it for a moment (BUMP_HALT_MS); it takes steering to get through.
// * When you come within TRIGGER_DIST of the van, THREE Griefer trollface men (troll-runner-model.js: the gunman's white stick man and face,
//   without his RPG) climb out of it, one after the other, and run after you. They run at RUN_SHARE of the car's top speed (m_MaxVel, so it
//   follows Hyper Speed): drive at full speed and they fall behind; drive slower than the man that is next to you and he catches you.
//   They give up once they are GIVE_UP away from you.
// * Caught = a man within CATCH_DIST of your car while you are slower than he is. Then it is the Traffic stop (forced-police-stop.js): the
//   car is forced to a halt and held, the game's policewoman pop-up says "Police! Pull over!", the men stand round the car, the bribe is
//   taken from the tank (BRIBE_SHARE, "electricity" while Electric Vehicle is on) and you are let go; the men run back to the van.
// * Only one checkpoint per activation; it appears SPAWN_MIN..SPAWN_MAX units ahead along the track's waypoint path (so it works round
//   bends) and goes away once you are well past it and the men are done.
// * The barriers are flat-coloured meshes from chaosmod.CarPhysics.spawnProp(), the van is the textured police van of police-van-prop.js
//   (flashing lights, no siren; spawnTexProp needs a rebuilt PYracer_chaos.swf). The hit check is done here: the car's path since the
//   last frame is sampled against the barriers (it moves up to 300 units a tick). Nothing is done while the game is putting the car back
//   on the track (isCarOut).
// * The engine fires `checkpoint` events ({ result: "hit" | "chase" | "caught" | "gave_up" }) and the Traffic stop's `policestop` events.

import { readPath, playerPose, locate, frameAt, worldAt, alongOf, latOf } from "../track.js";
import { clamp, approach, turnToward } from "../chase.js";
import { ensureVanPixels, vanReady, createVan, placeVan, flashVan, dropVan } from "./police-van-prop.js";
import { TrollRunner, POSE, STRIDE, loadGunmanHead } from "./troll-runner-model.js";
import { currency, payBribe, GUIDE_WARNING, TAU_PLAYER, HOLD_AFTER_MS, PAY_AT_MS, RELEASE_MS } from "./forced-police-stop.js";

const PHYS = "chaosmod.CarPhysics";
const SPAWN_MIN = 17000, SPAWN_MAX = 21000;   // first row this far ahead (along the path)
const ROWS = 4;
const ROW_SPACING = 4600;                     // along the road, between rows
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
const BUMP_HALT_MS = 700;                     // the car is held this long after it ran into a barrier
const JUMP = 1500;                            // the car moved further than this between two frames: it was put somewhere else
const DONE_BEHIND = 6000;                     // the checkpoint goes away this far past the last row
const DROP_FAR = 40000;
const VAN_LAT = -1500;                        // van: sideways from the path (on the verge right of the road edge)
const VAN_ALONG = 0.5;                        // ... and this share of ROW_SPACING past the first row

const MEN = 3;
const TRIGGER_DIST = 3500;                    // the men get out when you are this far before the van (along the road)
const EXIT_GAP_MS = 450;                      // one man gets out after the other
const RUN_SHARES = [0.62, 0.66, 0.7];         // their speeds as shares of the car's top speed
const RUN_ACCEL = 6000, RUN_TURN = 6;         // units/s^2, rad/s
const MAX_CYCLES = 2.4;                       // run cycles per second at the most (the game draws ~20 frames a second)
const CATCH_DIST = 330;                       // a man this close to your car (middle to middle) and faster than you catches you
const GIVE_UP = 12000;                        // all men further than this away from you: they stop running and go back (unseen)
const DOOR_OUT = 70;                          // they climb out this far beyond the van's side
const SPOTS = [[90, 230], [90, -230], [340, 0]];   // where they stand round the stopped car: [ahead, left] of its middle
const STAND_NEAR = 60;                        // ... and they stop running this close to it
const RETREAT_NEAR = 450, RETREAT_MAX_MS = 9000;    // back at the van (or this long after the stop): they are gone

// blocks: top, long sides, ends
const PALETTE = [0xa4a4a1, 0x85857f, 0x6a6a66, 0x4d4d4a];

const rad2deg = 180 / Math.PI;

let loading = null;                           // { head, error } - the men's face, shared by every activation
function ensureHead() {
  if (loading) return loading;
  loading = { head: null, error: null };
  loadGunmanHead().then((h) => { loading.head = h; }, (e) => { loading.error = e; console.warn("[chaos] checkpoint men:", e); });
  return loading;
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

function heightAt(ctx, x, z) {
  const y = ctx.bridge.call(ctx.game.client("m_Terrain.GetHeightInfo"), [x, z]);
  if (typeof y === "number") ctx.state.gy = y;
  return ctx.state.gy ?? 0;
}

function place(ctx, n, x, z, fr) {
  const { bridge } = ctx;
  const m = `${PHYS}::props.${n}`;
  bridge.set(`${m}.x`, x);
  bridge.set(`${m}.z`, z);
  bridge.set(`${m}.y`, heightAt(ctx, x, z));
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
    const row = { ns: [], fr, pieces, gapLo, gapHi, gapCenter: GAP_CENTERS[side] };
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
  state.vanFrame = frameAt(state.path, p, loc, first + ROW_SPACING * VAN_ALONG);
  return true;
}

/** The parked police van and the men inside it, once the pictures have loaded. */
function spawnVanAndMen(ctx) {
  const { game, state } = ctx;
  const fr = state.vanFrame;
  if (!fr || state.van != null || !vanReady() || !(loading.head || loading.error)) return;
  const c = worldAt(fr, VAN_LAT);
  const car = { x: c.x, z: c.z, hx: fr.sx, hz: fr.sz, speed: 0 };
  if (!createVan(ctx, car)) { state.van = false; return; }
  car.siren?.stop();                         // parked: lights only
  car.siren = null;
  placeVan(ctx, car, true);
  state.van = car;
  state.door = { fr, lat: VAN_LAT + car.w / 2 + DOOR_OUT };
  if (!loading.head) return;                 // no face: the checkpoint is only the obstacle
  for (let i = 0; i < MEN; i++) {
    const runner = new TrollRunner(ctx, loading.head, (x, z) => heightAt(ctx, x, z));
    if (!runner.ok) { for (const n of runner.propNumbers) game.dropProp(n); ctx.log?.("checkpoint man failed: " + game.getPhysics("lastError")); break; }
    state.men.push({ runner, i, share: RUN_SHARES[i % RUN_SHARES.length], x: 0, z: 0, hx: fr.sx, hz: fr.sz, speed: 0, cyc: 0, pose: -1, out: false, gone: false });
  }
}

/** Is the car at (x, z) touching this row? */
function overlapsRow(row, x, z) {
  if (Math.abs(alongOf(row.fr, x, z)) > DEPTH / 2 + CAR_HALF_LEN) return false;
  const lat = latOf(row.fr, x, z);
  for (const [lo, hi] of row.pieces) if (lat > lo - CAR_HALF_WID && lat < hi + CAR_HALF_WID) return true;
  return false;
}

/**
 * Did the car's path from `a` to `b` run INTO this row? A car that already touches it at `a` (it was stopped there by the men, or it
 * was put there) is not "running into" it: it must be able to drive out, or it would be put back on the same spot every frame, for good.
 */
function hitsRow(row, a, b) {
  if (overlapsRow(row, a.x, a.z)) return false;
  const len = Math.hypot(b.x - a.x, b.z - a.z);
  const steps = Math.max(1, Math.ceil(len / 40));
  for (let i = 1; i <= steps; i++) {
    const k = i / steps;
    // a car in the air (a NOS Nitro jump) passes over the blocks: its height above the ground (a.h -> b.h) is above their top
    if ((a.h ?? 0) + ((b.h ?? 0) - (a.h ?? 0)) * k >= HEIGHT) continue;
    if (overlapsRow(row, a.x + (b.x - a.x) * k, a.z + (b.z - a.z) * k)) return true;
  }
  return false;
}

// -- the men ---------------------------------------------------------------------------------------------------------------------------
/** The door of the van on the road side, `i` men's widths along it. */
function doorSpot(state, i) {
  const { fr, lat } = state.door;
  const along = (i - (MEN - 1) / 2) * 90;
  return worldAt({ x: fr.x + fr.sx * along, z: fr.z + fr.sz * along, sx: fr.sx, sz: fr.sz }, lat);
}

/** Runs one man for a frame: turns towards (tx, tz), speeds up or slows to `want` (units/s) and shows the right pose. */
function stepMan(m, dt, tx, tz, want) {
  const pos = m.runner.pos();
  if (pos) { m.x = pos.x; m.z = pos.z; }
  turnToward(m, tx, tz, RUN_TURN, dt);
  m.speed = approach(m.speed, want, RUN_ACCEL * dt);
  const running = m.speed > 60;
  if (running) m.cyc = (m.cyc + clamp(m.speed / STRIDE, 0, MAX_CYCLES) * dt) % 1;
  const idx = running ? Math.floor(m.cyc * POSE.RUN_N) % POSE.RUN_N : POSE.STAND;
  const yaw = Math.atan2(-m.hx, -m.hz);
  if (idx !== m.pose || !m.runner.visible) { m.runner.show(idx, m.x, m.z, yaw); m.pose = idx; }
  m.runner.drive(m.x, m.z, yaw, m.hx * m.speed, m.hz * m.speed);
}

function hideMen(ctx) {
  for (const m of ctx.state.men) { m.runner.hide(); m.gone = true; m.speed = 0; }
}

/** Starts the chase: the men get out of the van one after the other. */
function beginChase(ctx) {
  const { state } = ctx;
  state.phase = "chase";
  state.chaseMs = 0;
  ctx.log?.("the men get out");
  ctx.engine.dispatchEvent(new CustomEvent("checkpoint", { detail: { result: "chase" } }));
}

function chaseStep(ctx, dtMs, p, out, speedP) {
  const { bridge, game, state } = ctx;
  const dt = Math.min(dtMs, 100) / 1000;
  state.chaseMs += dtMs;
  ctx.durationMs += dtMs;                                   // the effect doesn't run out in the middle of the chase
  const top = bridge.num(game.player("m_MaxVel"), 300) * 12;
  let nearest = Infinity, caught = false;
  for (const m of state.men) {
    if (m.gone) continue;
    if (!m.out) {
      if (state.chaseMs < m.i * EXIT_GAP_MS) continue;
      const d = doorSpot(state, m.i);
      m.x = d.x; m.z = d.z; m.out = true;
    }
    m.runSpeed = top * m.share;
    stepMan(m, dt, p.x, p.z, m.runSpeed);
    const d = Math.hypot(m.x - p.x, m.z - p.z);
    nearest = Math.min(nearest, d);
    if (!out && d < CATCH_DIST && speedP < m.runSpeed) caught = true;
  }
  if (caught) { beginStop(ctx); return; }
  if (nearest === Infinity) return;                         // nobody is out yet
  if (nearest > GIVE_UP) {
    hideMen(ctx);
    state.phase = "done";
    ctx.log?.("the men gave up");
    ctx.engine.dispatchEvent(new CustomEvent("checkpoint", { detail: { result: "gave_up" } }));
  }
}

/** Caught: the Traffic stop (forced-police-stop.js). */
function beginStop(ctx) {
  const { engine, game, state } = ctx;
  state.phase = "stop";
  state.stop = { ms: 0, paid: false, currency: currency(ctx), amount: 0 };
  game.showGuide(GUIDE_WARNING, "Police! Pull over!\rPapers, please.");     // \r = new line; the pop-up text box fits two short lines
  ctx.log?.("caught: forced stop");
  engine.dispatchEvent(new CustomEvent("checkpoint", { detail: { result: "caught" } }));
  engine.dispatchEvent(new CustomEvent("policestop", { detail: { phase: "stopped", currency: state.stop.currency } }));
}

function stopStep(ctx, dtMs, p, out) {
  const { engine, game, state } = ctx;
  const dt = Math.min(dtMs, 100) / 1000;
  const s = state.stop;
  s.ms += dtMs;
  ctx.durationMs += dtMs;                                   // the effect doesn't run out in the middle of the stop
  // you: forced to a halt, held there whatever the throttle does
  const k = s.ms > HOLD_AFTER_MS ? 0 : Math.exp(-dt / TAU_PLAYER);
  if (!out) game.setPlayerVelocity(p.vx * k, p.vz * k);
  // the men: round the car
  const hl = Math.hypot(p.hx, p.hz) || 1, hx = p.hx / hl, hz = p.hz / hl;
  for (const m of state.men) {
    if (m.gone || !m.out) continue;
    const [a, l] = SPOTS[m.i % SPOTS.length];
    const sx = p.x + hx * a - hz * l, sz = p.z + hz * a + hx * l;
    const d = Math.hypot(sx - m.x, sz - m.z);
    if (d > STAND_NEAR) stepMan(m, dt, sx, sz, Math.min(m.runSpeed, d * 3));
    else stepMan(m, dt, p.x, p.z, 0);
  }
  if (!s.paid && s.ms >= PAY_AT_MS) payBribe(ctx);
  if (s.ms >= RELEASE_MS) {
    game.hideGuide();
    state.phase = "retreat";
    state.retreatMs = 0;
    engine.dispatchEvent(new CustomEvent("policestop", { detail: { phase: "left" } }));
  }
}

/** After the stop the men run back to the van; they are gone once they are in it. */
function retreatStep(ctx, dtMs, p) {
  const { state } = ctx;
  const dt = Math.min(dtMs, 100) / 1000;
  state.retreatMs += dtMs;
  let left = false;
  for (const m of state.men) {
    if (m.gone || !m.out) continue;
    const d = doorSpot(state, m.i);
    const dist = Math.hypot(d.x - m.x, d.z - m.z);
    if (dist < RETREAT_NEAR || Math.hypot(m.x - p.x, m.z - p.z) > GIVE_UP || state.retreatMs > RETREAT_MAX_MS) { m.runner.hide(); m.gone = true; m.speed = 0; continue; }
    stepMan(m, dt, d.x, d.z, m.runSpeed);
    left = true;
  }
  if (!left) state.phase = "done";
}

export default {
  id: "military_checkpoint",
  name: "Military Checkpoint",
  duration: 60,

  start(ctx) {
    const { state } = ctx;
    state.path = readPath(ctx);
    state.rows = [];
    state.vanFrame = null;
    state.van = null;                    // the van's car object once it stands (false: it failed)
    state.door = null;
    state.men = [];
    state.phase = "armed";               // armed -> chase -> stop -> retreat -> done (or chase -> done)
    state.last = null;
    state.haltMs = 0;
    state.gy = 0;
    state.chaseMs = 0;
    state.retreatMs = 0;
    state.stop = null;
    ensureVanPixels();
    ensureHead();
    if (state.path.length < 4 || !ctx.game.isRacing() || !spawnCheckpoint(ctx)) {
      ctx.log?.("no room for a checkpoint");
      state.phase = "none";               // tick() ends the effect (the engine only lists it after start() returns)
    }
  },

  tick(ctx, dtMs) {
    const { game, state } = ctx;
    if (state.phase === "none") { ctx.engine.stopEffect(ctx.effect.id); return; }
    if (!game.isRacing()) return;
    spawnVanAndMen(ctx);
    if (state.van) flashVan(ctx, state.van, dtMs);
    const p = playerPose(ctx);
    p.h = Math.max(0, p.y - heightAt(ctx, p.x, p.z));     // how high above the ground (a jump)
    const speedP = Math.hypot(p.vx, p.vz) * 12;           // units/s
    // while the game is putting the car back on the track (isCarOut) or if the car was moved somewhere else
    // there is no driving through anything: don't count the jump as a hit, and leave the car alone
    const out = ctx.bridge.get(game.player("isCarOut")) === true;
    let last = state.last || p;
    const jumped = Math.hypot(p.x - last.x, p.z - last.z) > JUMP;
    state.last = { x: p.x, z: p.z, h: p.h };
    if (out || jumped) last = p;

    if (state.haltMs > 0) {                               // bumped into a barrier: the car is held for a moment
      state.haltMs -= dtMs;
      if (!out) game.setPlayerVelocity(0, 0);
    }

    if (state.phase === "stop") { stopStep(ctx, dtMs, p, out); return; }   // the car stands: no barrier to hit

    // the barriers are an obstacle: the car is put back where it was before it ran into one
    if (!out) {
      for (let i = 0; i < state.rows.length; i++) {
        const row = state.rows[i];
        if (hitsRow(row, last, p)) {
          ctx.bridge.set(game.player("currState.loc.x"), last.x);
          ctx.bridge.set(game.player("currState.loc.z"), last.z);
          game.setPlayerVelocity(0, 0);
          state.haltMs = BUMP_HALT_MS;
          state.hit = { row: i, along: Math.round(alongOf(row.fr, p.x, p.z)), lat: Math.round(latOf(row.fr, p.x, p.z)), gap: [row.gapLo, row.gapHi] };
          ctx.log?.(`barrier ${i}`);
          ctx.engine.dispatchEvent(new CustomEvent("checkpoint", { detail: { result: "hit", row: i } }));
          break;
        }
      }
    }

    if (state.phase === "armed" && state.van && state.men.length && state.door && !out) {
      // the men get out when you come near the van (and if you drive past it at once, they run after you)
      if (alongOf(state.door.fr, p.x, p.z) > -TRIGGER_DIST) beginChase(ctx);
    }
    if (state.phase === "chase") chaseStep(ctx, dtMs, p, out, speedP);
    else if (state.phase === "retreat") retreatStep(ctx, dtMs, p);

    // gone once well past it (or far away) and the men are done
    const lastRow = state.rows[state.rows.length - 1];
    if (lastRow && (state.phase === "done" || (state.phase === "armed" && !state.men.length))) {
      const gone = alongOf(lastRow.fr, p.x, p.z) > DONE_BEHIND || Math.hypot(p.x - lastRow.fr.x, p.z - lastRow.fr.z) > DROP_FAR;
      if (gone) ctx.engine.stopEffect(ctx.effect.id);
    }
  },

  stop(ctx) {
    const { game, state } = ctx;
    if (state.phase === "stop") game.hideGuide();
    for (const m of state.men || []) for (const n of m.runner.propNumbers) game.dropProp(n);
    for (const r of state.rows || []) for (const n of r.ns) game.dropProp(n);
    if (state.van) dropVan(ctx, state.van);
    state.rows = [];
    state.men = [];
    state.van = null;
  },
};
