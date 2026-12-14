// Game-specific knowledge lives here, so effects can stay short.
// Field names come from the bytecode dump (python tools/dump_abc.py PYracer.swf).

export const PATHS = {
  common: "RockRacer::GameCommon",                  // common.RGameCommon
  client: "RockRacer::GameCommon.GameClient",       // player.RGameClient (the race itself)
  physics: "chaosmod.CarPhysics",                   // drift/rollover layer (tools/carphysics.py)
};

// player.RGameClient render modes
export const RENDER = { LOADING: 0, READY: 1, PLAYING: 2, SCORE: 3, END: 4, ABORT: 5 };

// Const.RActionState.COLLISION_WALL
const COLLISION_WALL = 701;
// ui.RGuideWindow directions, and how long (frames, 20 a second) a violation's message stays up
const GUIDE_COLLISION = 4, GUIDE_WARNING = 3, VIOLATION_MESSAGE_FRAMES = 80;
/** m_delta of the player's car body (RCar.VisibleHighModel etc.): what upright chaos meshes get so they sort against it by real depth. */
export const DEPTH_UPRIGHT = -1000;

export class Game {
  constructor(bridge) {
    this.bridge = bridge;
  }

  /** Path inside the current race client, e.g. game.client("oil"). */
  client(sub = "") {
    return sub ? `${PATHS.client}.${sub}` : PATHS.client;
  }

  renderMode() {
    return this.bridge.num(this.client("m_RenderMode"), -1);
  }

  /** True while a race is running (the chaos timer only runs then by default). */
  isRacing() {
    return this.renderMode() === RENDER.PLAYING;
  }

  /** The game's own pause (quit dialog, info/guide windows); its race timer stops too. */
  isPaused() {
    return this.bridge.get(this.client("_pause")) === true;
  }

  /**
   * Stops (or resumes) game time: RGameClient.pause, the setter the game's own pause screen uses. Cars, traffic and the race timer
   * freeze (the timer's paused time is taken off when it resumes); the camera and drawing go on. Unlike the pause screen it shows
   * no dialog, and Esc does nothing while it is on.
   */
  setPaused(paused) {
    return this.bridge.set(this.client("pause"), !!paused);
  }

  /**
   * Dolly zoom (tools/carphysics.py, camDolly / camFov): `fov` scales the lens (< 1 = wider field of view, 1 = normal) and the chase
   * camera moves `dolly` of the way towards the car (0 = where the game has it). dolly = 1 - fov keeps the car the same size on screen.
   * Works on a paused game too. (Camera3D.zoom does nothing in this game: it projects through its own fixed matrix.)
   */
  setDollyZoom(dolly = 0, fov = 1) {
    this.setPhysics("camDolly", dolly);
    this.setPhysics("camFov", fov);
  }

  /**
   * One strong kick for the player's car, 15 degrees above the horizon, forward (tools/carphysics.py, launch): `power` is the speed added, as a
   * multiple of the car's base top speed. Applied at the end of the next VelocityControl; the car then flies until it lands.
   */
  launchCar(power) {
    return this.setPhysics("launch", power);
  }

  /**
   * Free camera (tools/carphysics.py, camFree): the camera stands at `pos` and looks at `look` ({ x, y, z } each), whatever the car does,
   * from the next frame on and until releaseFreeCamera(). Call it every frame to move it. Works on a paused game (which keeps the high
   * frame rate meanwhile).
   */
  setFreeCamera(pos, look) {
    const P = (k, v) => this.setPhysics(k, v);
    P("camPX", pos.x); P("camPY", pos.y); P("camPZ", pos.z);
    P("camLX", look.x); P("camLY", look.y); P("camLZ", look.z);
    P("camFree", true);
  }

  releaseFreeCamera() {
    this.setPhysics("camFree", false);
  }

  /** Where the game's camera is now: { x, y, z } (null if it can't be read). */
  cameraPos() {
    const n = (k) => this.bridge.num(this.client(`m_View.camera.${k}`), NaN);
    const c = { x: n("x"), y: n("y"), z: n("z") };
    return [c.x, c.y, c.z].every(Number.isFinite) ? c : null;
  }

  // -- smooth motion ----------------------------------------------------------
  // The game moves everything in 12 ticks a second and draws 20 frames a second. The patched SWF (tools/carphysics.py, smoothFrame)
  // can draw each frame between the last two ticks (smooth: the picture then runs one tick, 83 ms, behind the physics) and draw more
  // frames a second during the race (frameRate; the game's per-frame counters are kept at 20 a second, its physics doesn't change).

  /** Applies the "Motion" settings: frames a second during the race (20 = the game's own) and render interpolation on / off. */
  applyMotion({ frameRate = 20, smoothMotion = true } = {}) {
    const fr = Number(frameRate) || 20;
    this.setPhysics("frameRate", fr > 20 ? fr : 0);
    this.setPhysics("smooth", !!smoothMotion);
  }

  /** How far (ms) what is drawn is behind the physics: one tick with smooth motion on, else none on average to speak of. */
  displayLagMs() {
    return this.getPhysics("smooth") === true ? 1000 / 12 : 0;
  }

  /**
   * Moves the race clock's start by ms (the HUD timer shows now - start): positive = that much time does not count, negative = it counts
   * extra. Unlike addTimePenalty this is not a penalty (no count).
   */
  shiftTimer(ms) {
    if (Number.isFinite(ms) && ms !== 0) this._shiftRaceStart(ms);
  }

  /**
   * Moves the start of the race by ms in both places the game keeps it: the HUD timer shows now - m_TimerView._stime, but the finish
   * screen (RCongrate) shows m_LapTimes[lap] - m_LapTimes[0] of the player's car (raw getTimer() values pushed at the start and at
   * each lap). Shifting only _stime leaves the two disagreeing. (The game's own pause shifts both too, see RGameClient.pause.)
   */
  _shiftRaceStart(ms) {
    const stime = this.client("m_TimerView._stime");
    const start = this.bridge.num(stime);
    if (start != null) this.bridge.set(stime, start + ms);
    const lap0 = this.player("m_LapTimes.0");
    const t0 = this.bridge.num(lap0);
    if (t0 != null) this.bridge.set(lap0, t0 + ms);
  }

  // -- fuel ----------------------------------------------------------------
  // RGameClient.oil: decremented by 1 per game tick (12/s) while accelerating
  // or braking; maxOil = 1000; pickups call addOil() (+300). Below 1 the car stalls.
  getFuel() {
    return this.bridge.num(this.client("oil"));
  }

  getMaxFuel() {
    return this.bridge.num(this.client("maxOil"), 1000);
  }

  setFuel(value) {
    const max = this.getMaxFuel();
    const v = Math.max(0, Math.min(max, value));
    this.bridge.set(this.client("oil"), v);
    this.refreshFuelGauge(v, max);
    return v;
  }

  /**
   * The keys the game sees held: bit 1 up, 2 down, 4 left, 8 right, 16 space (RGameClient.KeyMask).
   * The game only throttles / brakes (and burns fuel) when exactly one of up / down is held; with both held
   * it does neither, and the car just keeps whatever it was doing - see guardFuelExploit in engine.js.
   */
  getKeyMask() {
    return this.bridge.num(this.client("KeyMask"), 0) | 0;
  }

  // -- car physics (drift / rollover) -----------------------------------------
  // Always on. Vanilla driving never exceeds the grip limit; raising the
  // player car's m_MaxVel, m_TurnFact etc. above their original values lets
  // the car slide and roll. Tunables: see TUNABLES in tools/carphysics.py.

  /** Player car path, e.g. game.player("m_MaxVel"). */
  player(sub = "") {
    const id = this.bridge.num(this.client("m_PlayerID"), 0);
    return this.client(`m_CarList.${id}` + (sub ? "." + sub : ""));
  }

  /** Live physics state of the player: { roll, spin, sliding, over, J, grip, ... }. */
  physicsState() {
    const s = {};
    for (const k of ["roll", "rollVel", "spin", "sliding", "over", "J", "grip", "lat"]) {
      s[k] = this.bridge.get(`${PATHS.physics}::player.${k}`);
    }
    return s;
  }

  getPhysics(name) {
    return this.bridge.get(`${PATHS.physics}::${name}`);
  }

  setPhysics(name, value) {
    return this.bridge.set(`${PATHS.physics}::${name}`, value);
  }

  /**
   * Shove the player car: sideways speed (+ = to its right), yaw spin and roll
   * speed in degrees per game tick (12 ticks/s). kickPlayer(0, 0, 70) tips it over.
   */
  kickPlayer(lateral = 0, spin = 0, roll = 0) {
    return this.bridge.call(`${PATHS.physics}::kickPlayer`, [lateral, spin, roll]) === true;
  }

  // -- fuel barrels -------------------------------------------------------------
  // Pickups are RTreasure objects of type TREE3 ("Oil"); touching one calls addOil().

  /**
   * Puts a fuel barrel on the track `dist` units ahead of the player (following the
   * track's waypoint path, so it works around bends), `side` units to the right of
   * the racing line. Returns false if there was no valid spot (off the map, no path).
   */
  spawnBarrel(dist, side = 0) {
    return this.bridge.call(`${PATHS.physics}::spawnBarrel`, [dist, side]) === true;
  }

  /**
   * The HUD fuel gauge's barrel picture: on = true swaps it for a lightning bolt (electric car), false puts the barrel back.
   * Idempotent; the HUD rebuilds the gauge now and then (new race, info pop-up), so callers repeat it while it matters.
   */
  setOilIcon(on) {
    return this.bridge.call(`${PATHS.physics}::setOilIcon`, [!!on]) === true;
  }

  /** Hides every barrel spawnBarrel() made that hasn't been collected. */
  clearBarrels() {
    return this.bridge.call(`${PATHS.physics}::clearBarrels`, []) === true;
  }

  // -- the policewoman pop-up ----------------------------------------------------------
  // ui.RGuideWindow (RGameClient.mc_GuideWnd): the game shows it before turns. direction: 0 left, 1 right,
  // 2 forward, 3 warning ("warring"). Don't use 4 (collision): that one takes health off.

  /** Shows the policewoman with `text` (\r = new line) until hideGuide() is called. */
  showGuide(direction, text) {
    return this.bridge.call(this.client("mc_GuideWnd.onStart"), [direction, text]);
  }

  hideGuide() {
    return this.bridge.call(this.client("mc_GuideWnd.onEnd"), []);
  }

  /**
   * One violation: what the game does when the car hits a wall or a parked car, and 6 of them end the game (tools/violations.py).
   * Without `text` it is exactly that: RCar.SetAction(COLLISION_WALL), i.e. the collision sound and the policewoman's pop-up
   * ("Do not hit cars or vans..."), whose handler (RGuideWindow.onPauseScreen) takes a share off the health bar and bumps the counter.
   * With `text` (
 = new line) the share is taken the same way, but the pop-up then shows the policewoman's warning with that
   * message instead of the fixed collision picture (which has no text field). Both happen in this one call, so the collision
   * picture is never drawn.
   * The pop-up ignores a hit while it is showing a recent message (its `time` counter above 50 frames), so that is cleared first.
   */
  violation(text = "", frames = VIOLATION_MESSAGE_FRAMES) {
    const guide = this.client("mc_GuideWnd");
    this.bridge.set(`${guide}.time`, -1);
    if (!text) {
      this.bridge.set(`${guide}.guideString`, "");
      return this.bridge.call(this.player("SetAction"), [COLLISION_WALL]);
    }
    this.bridge.set(`${guide}.direction`, GUIDE_COLLISION);
    this.bridge.call(`${guide}.onPauseScreen`, [null]);         // the damage (and the whistle); may end the game
    this.bridge.call(`${guide}.onStart`, [GUIDE_WARNING, text]);  // the message: the window is past its intro, so this shows it at once
    this.bridge.set(`${guide}.time`, frames);                     // it counts down 20 a second; at 0 the pop-up goes away
    return true;
  }

  /**
   * One violation without the policewoman: the same health share off and counter bump as violation() (it is the game's own handler,
   * RGuideWindow.onPauseScreen with the collision direction, so the step and the game over after the sixth stay in one place; its
   * whistle still plays), but the pop-up is put straight back the way it was - hidden (frame 1), or the intro / outro it was playing, or
   * the turn message it was showing (frames 5-9; its text is written again, the frame change rebuilds the text field).
   */
  silentViolation() {
    const guide = this.client("mc_GuideWnd");
    const b = this.bridge;
    const frame = b.num(`${guide}.currentFrame`, 1);
    const time = b.num(`${guide}.time`, 0);
    const direction = b.get(`${guide}.direction`);
    b.set(`${guide}.time`, -1);                           // (the handler ignores a hit while a recent message is up)
    b.set(`${guide}.direction`, GUIDE_COLLISION);
    b.call(`${guide}.onPauseScreen`, [null]);             // the damage; jumps the window to its collision frame; may end the game
    if (typeof direction === "number") b.set(`${guide}.direction`, direction);
    if (frame <= 1) {
      b.call(`${guide}.gotoAndStop`, [1]);
      b.set(`${guide}.time`, 0);
    } else if (frame >= 5 && frame <= 9) {
      b.call(`${guide}.gotoAndStop`, [frame]);
      b.set(`${guide}.txt_Content.text`, b.get(`${guide}.guideString`) ?? "");
      b.set(`${guide}.time`, time);
    } else {
      b.call(`${guide}.gotoAndPlay`, [frame]);            // intro (it still shows its message at frame 4) or outro
      b.set(`${guide}.time`, time);
    }
    return true;
  }

  /**
   * Put the player's car back on the track (RCar.ReturnToTrack), unless that is already happening. For effects only: it is
   * remembered as "our" reset, so violations.js doesn't count it as the car going out of bounds (the game's own resets are).
   */
  returnToTrack() {
    if (this.bridge.get(this.player("isCarOut")) === true) return false;
    this.lastOwnReturn = performance.now();
    this.bridge.call(this.player("ReturnToTrack"), []);
    return true;
  }

  /**
   * Show or hide the player's whole car: body and the four wheels. The game shows them again every frame (its LOD code writes
   * `visible`), so the physics layer (tools/carphysics.py, `hideCar`) hides them again right after that code. NOT by scaling them
   * down: a scale write makes PV3D rebuild the orientation from Euler angles, which turned the car 180 degrees against its pose
   * (m_Direction backwards, left/right inverted afterwards), and a shrunk render object slows the car. Safe to call every frame.
   */
  setCarVisible(visible) {
    this.setPhysics("hideCar", !visible);
  }

  // -- wheels, penalties -----------------------------------------------------------
  /** Show or hide one wheel of the player's car: 0 front left, 1 front right, 2 back left, 3 back right. */
  setWheelVisible(index, visible) {
    const name = ["m_FLWheelObject", "m_FRWheelObject", "m_BLWheelObject", "m_BRWheelObject"][index];
    return this.bridge.set(this.player(`${name}.visible`), !!visible);
  }

  /**
   * Adds seconds to the race time: the HUD timer shows (now - start time), so moving the start time back
   * makes the clock jump forward. Counts a penalty too. Returns the number of penalties so far.
   */
  addTimePenalty(seconds) {
    this._shiftRaceStart(-seconds * 1000);
    this.penalties = (this.penalties || 0) + 1;
    return this.penalties;
  }

  // -- flat-coloured props -------------------------------------------------------------
  /**
   * Puts a mesh in the scene: verts [x,y,z,...], tris [a,b,c,colour,...] (colour = index into pal, a list of
   * 0xRRGGBB). Returns its number (or -1); move it with bridge.set(`${PATHS.physics}::props.N.x`, ...).
   */
  spawnProp(verts, tris, pal, bias = DEPTH_UPRIGHT) {
    const n = this.bridge.call(`${PATHS.physics}::spawnProp`, [verts, tris, pal]);
    if (typeof n !== "number" || n < 0) return -1;
    this.setDepthBias(`props.${n}`, bias);
    return n;
  }

  /**
   * Like spawnProp but textured: uvs [u,v,...] per vertex, tris [a,b,c,...], pix = w*h pixels (0xRRGGBB, row by row).
   * Returns its number (or -1); dropProp / clearProps / property writes work as for spawnProp.
   */
  spawnTexProp(verts, uvs, tris, pix, w, h, bias = DEPTH_UPRIGHT) {
    const n = this.bridge.call(`${PATHS.physics}::spawnTexProp`, [verts, uvs, tris, pix, w, h]);
    if (typeof n !== "number" || n < 0) return -1;
    this.setDepthBias(`props.${n}`, bias);
    return n;
  }

  /** A textured traffic car (tools/carphysics.py spawnTraffic; mat from makeTrafficMaterial). Returns its number (or -1). */
  spawnTraffic(verts, uvs, tris, mat) {
    const n = this.bridge.call(`${PATHS.physics}::spawnTraffic`, [verts, uvs, tris, mat]);
    if (typeof n !== "number" || n < 0) return -1;
    this.setDepthBias(`traffic.${n}`, DEPTH_UPRIGHT);
    return n;
  }

  /**
   * Papervision sorts triangles back to front by screenZ + the mesh's m_delta. The game gives the player's car (and the other cars,
   * particles, treasure) a bias of -1000 so it wins against the terrain's +300, and a mesh of ours with bias 0 is sorted as if it were
   * 1000 units *further* away than the car: a man standing in front of the car was drawn behind it. Upright things get the car's bias
   * (DEPTH_UPRIGHT, the default), so they sort against the car by their real distance; things lying on the road (pot holes, the spike
   * strip) pass 0, so the car always draws over them. `path` is `props.N` or `traffic.N`.
   */
  setDepthBias(path, bias) {
    if (bias) this.bridge.set(`${PATHS.physics}::${path}.m_delta`, bias);
  }

  /**
   * Turns a picture (pix = w*h pixels, 0xRRGGBB, row by row) into a material for traffic cars (spawnTraffic in
   * tools/carphysics.py). Returns its number, or -1. Call once per picture.
   */
  makeTrafficMaterial(pix, w, h) {
    const n = this.bridge.call(`${PATHS.physics}::makeTrafficMat`, [pix, w, h]);
    return typeof n === "number" ? n : -1;
  }

  /**
   * Moves a mesh by itself at (vx, vz) units per second, in step with the game's own ticks (the player and the camera
   * step 12 times a second, so a mesh the page nudges every browser frame looks laggy). group 0 = traffic car
   * (spawnTraffic), 1 = prop (spawnProp / spawnTexProp). Read its position back with bridge.num(`...props.N.x`);
   * only write x / z to teleport it. Needs the SWF with CarPhysics.setVel.
   */
  setMeshVelocity(group, n, vx, vz) {
    return this.bridge.call(`${PATHS.physics}::setVel`, [group, n, vx, vz]) === true;
  }

  /**
   * Draws a prop single-sided: triangles facing away from the camera are skipped (spawnProp makes them double-sided). Only for a closed
   * mesh whose triangles are wound clockwise seen from outside (Papervision's front faces; Blender's are the other way round, see
   * tools/m150/bake.py): cheaper, and the back faces can't be
   * sorted in front of the front ones.
   */
  setPropSingleSided(n, single = true) {
    return this.bridge.set(`${PATHS.physics}::props.${n}.geometry.faces.0.material.doubleSided`, !single);
  }

  dropProp(n) {
    return this.bridge.call(`${PATHS.physics}::dropProp`, [n]) === true;
  }

  clearProps() {
    return this.bridge.call(`${PATHS.physics}::clearProps`, []) === true;
  }

  /** Sets the player's velocity (units per game tick, 12 ticks/s). */
  setPlayerVelocity(vx, vz) {
    this.bridge.set(this.player("currState.vel.x"), vx);
    this.bridge.set(this.player("currState.vel.z"), vz);
  }

  /** Player speed in game units per second (the game runs 12 ticks/s). */
  playerSpeed() {
    return this.bridge.num(this.player("currState.vel.length"), 0) * 12;
  }

  /** The HUD gauge only updates when the game consumes fuel - nudge it ourselves. */
  refreshFuelGauge(value = this.getFuel(), max = this.getMaxFuel()) {
    if (value == null) return;
    const frame = Math.max(1, Math.round((value / max) * 100));
    this.bridge.call(this.client("mc_InfoWnd.mc_Oil.gotoAndStop"), [frame]);
  }
}
