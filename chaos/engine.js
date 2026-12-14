// Chaos engine: effect registry, cycle timer, voting rounds and effect lifecycle.
//
// Effect definition (see chaos/effects/*.js):
//   export default {
//     id: "fuel_leak",              // unique, stable (used for settings)
//     name: "Leaky Fuel Tank",      // shown to chat / overlay
//     duration: 30,                 // seconds; 0 = one-shot effect
//     weight: 1,                    // optional relative chance of being offered
//     exclusive: "cutscene",        // optional group: never runs together with another effect of it, they are queued instead
//     stack: "extend",              // optional, what triggering it again while it runs does (see trigger()):
//                                   //   (none)   restart: the running one is stopped and a new one starts
//                                   //   "extend" the running one lasts `duration` longer (start() is not called again)
//                                   //   "multi"  a second, independent activation starts next to the running one (own state, own timer)
//                                   //   "queue"  (with `exclusive`) every trigger is queued, one after the other
//     start(ctx) {}, tick(ctx, dtMs) {}, stop(ctx) {},  // all optional
//     extend(ctx, addedMs) {}       // optional, "extend" only: called when time has been added to the running activation
//   }
// ctx = { bridge, game, engine, effect, key, state: {}, durationMs, elapsedMs, remainingMs, log }
// `ctx.state` is a scratch object private to one activation. `ctx.key` identifies the activation ("fuel_leak#3"); with
// stack "multi" there can be several activations of one effect, so an effect that stops itself calls `engine.stopEffect(ctx)`
// (stopEffect("id") stops every activation of that effect) and registers anything it shares with others under `ctx.key`.

import { Violations } from "./violations.js";
import { Targets } from "./targets.js";

const STORAGE_KEY = "chaosmod.settings.v1";

const FUEL_KEYS = 1 | 2;          // RGameClient.KEY_UP | KEY_DOWN
const TICKS_PER_SECOND = 12;      // the game burns 1 fuel per tick while the throttle is held
const VOTE_OPTIONS = 3;           // effects offered per vote
const FUEL_GUARD_MIN_SPEED = 100; // units/s (top speed is ~3600)
const QUEUE_GAP_MS = 1500;        // pause between two queued cutscene-like effects (running game time)

export const DEFAULT_SETTINGS = {
  mode: "random",            // "twitch" = chat votes, "random" = no voting
  channel: "",
  cycleSeconds: 20,         // time between effects (= length of a vote)
  resolution: "majority",    // "majority" | "proportional" (chance = share of votes)
  showVotesInGame: false,    // hide options from the streamer; the OBS overlay shows them
  disabled: {},              // effectId -> true
  obsEnabled: false,         // relay state to overlay.html through OBS WebSocket
  obsUrl: "ws://127.0.0.1:4455",
  obsPassword: "",
  frameRate: 60,             // frames drawn per second during the race (the game's own 20 = original); see Game.applyMotion
  smoothMotion: true,        // draw cars and moving props between the game's 12 Hz ticks (render interpolation, tools/carphysics.py)
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch (e) { /* storage unavailable */ }
  return { ...DEFAULT_SETTINGS };
}

function saveSettings(s) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
}

function weightedPick(items, weightOf) {
  const total = items.reduce((a, it) => a + Math.max(0, weightOf(it)), 0);
  if (total <= 0) return items[Math.floor(Math.random() * items.length)];
  let r = Math.random() * total;
  for (const it of items) {
    r -= Math.max(0, weightOf(it));
    if (r < 0) return it;
  }
  return items[items.length - 1];
}

export class ChaosEngine extends EventTarget {
  constructor({ bridge, game, settings = loadSettings() }) {
    super();
    this.bridge = bridge;
    this.game = game;
    this.settings = settings;
    this.effects = new Map();
    this.active = [];          // { effect, ctx } (an effect with stack "multi" can be in it several times)
    this._uid = 0;             // activation counter, for ctx.key
    this.queue = [];           // ids of exclusive effects waiting for the running one of their group to end (an id can be in it twice)
    this._queueIdleMs = 0;
    this.history = [];         // last triggered effects, newest first
    this.round = 0;
    this.options = [];         // [{ label, effectId }]
    this.votes = new Map();    // voter -> option index
    this.elapsedMs = 0;
    this.manualPause = false;
    this.gamePaused = false;   // the game's own pause (Esc / quit dialog)
    this.racing = false;
    this.targets = new Targets(this);          // other vehicles a rocket can destroy (targets.js)
    this.violations = new Violations(this);   // the collision pop-ups effects and the physics report (violations.js)
    this.running = false;
    this._last = 0;
    this._lastEmit = 0;
    this._dirty = true;
  }

  // -- registry ---------------------------------------------------------------
  register(effect) {
    if (!effect || !effect.id || !effect.name) throw new Error("effect needs id and name");
    if (this.effects.has(effect.id)) console.warn(`[chaos] effect ${effect.id} registered twice`);
    this.effects.set(effect.id, { duration: 30, weight: 1, ...effect });
    this._dirty = true;
  }

  enabledEffects() {
    return [...this.effects.values()].filter((e) => !this.settings.disabled[e.id]);
  }

  updateSettings(patch) {
    const before = this.settings;
    this.settings = { ...before, ...patch };
    saveSettings(this.settings);
    const reroll = ["disabled", "mode"].some(
      (k) => k in patch && JSON.stringify(patch[k]) !== JSON.stringify(before[k]));
    if (reroll) this.newRound();
    this._dirty = true;
    this.dispatchEvent(new CustomEvent("settings", { detail: this.settings }));
  }

  // -- lifecycle ------------------------------------------------------------------
  start() {
    if (this.running) return;
    this.running = true;
    if (!this.options.length) this.newRound();
    this._last = performance.now();
    const loop = (now) => {
      if (!this.running) return;
      this._frame(now);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  get cycleMs() {
    return Math.max(5, Number(this.settings.cycleSeconds) || 20) * 1000;
  }

  get timerRunning() {
    // timers always freeze in menus / loading screens
    return !this.manualPause && !this.gamePaused && this.racing;
  }

  _frame(now) {
    const dt = Math.min(250, Math.max(0, now - this._last));
    this._last = now;
    let racing = false;
    let gamePaused = false;
    let known = false;         // false when the game could not be read this frame
    try {
      racing = this.game.isRacing();
      gamePaused = racing && this.game.isPaused();
      known = true;
    } catch (e) { /* game not ready */ }
    if (known && this.racing && !racing) this._resetForRaceEnd();
    if (known && racing && !this.racing) this._applyDifficulty();
    if (racing !== this.racing || gamePaused !== this.gamePaused) {
      this.racing = racing;
      this.gamePaused = gamePaused;
      this._dirty = true;
    }

    this._guardFuelExploit(dt, racing && !gamePaused);
    try { this.violations.update(now, racing, racing && !gamePaused); } catch (e) { /* game not ready */ }

    if (this.timerRunning) {
      for (const entry of [...this.active]) {
        const ctx = entry.ctx;
        ctx.elapsedMs += dt;
        ctx.remainingMs = Math.max(0, ctx.durationMs - ctx.elapsedMs);
        this._invoke(entry.effect, "tick", ctx, dt);
        if (ctx.remainingMs <= 0) this.stopEffect(ctx);
      }
      this._pumpQueue(dt);
      this.elapsedMs += dt;
      if (this.elapsedMs >= this.cycleMs) this.endCycle();
    }

    if (this._dirty || now - this._lastEmit > 250) {
      this._dirty = false;
      this._lastEmit = now;
      this.dispatchEvent(new CustomEvent("state", { detail: this.snapshot() }));
    }
  }

  // The intro's difficulty choice (tools/tracks.py): `cycle` is the seconds between effects, `serial` counts the choices. A new
  // choice replaces the "Seconds between effects" setting; until one is made the setting is left alone.
  _applyDifficulty() {
    try {
      const serial = this.bridge.num("chaosmod.Tracks::serial", 0);
      if (serial === this._difficultySerial) return;
      this._difficultySerial = serial;
      const secs = this.bridge.num("chaosmod.Tracks::cycle", 0);
      if (secs > 0) this.updateSettings({ cycleSeconds: secs });
    } catch (e) { /* game not ready */ }
  }

  // The race is over (finished, failed, aborted or quit): every running effect is stopped, so nothing carries
  // over into the next map, and the cycle starts again from zero with a fresh round of options.
  _resetForRaceEnd() {
    this.stopAll();
    this.elapsedMs = 0;
    this.newRound();
  }

  // Fuel exploit fix: the game burns fuel only while exactly one of up / down is held. With both held it neither
  // accelerates nor brakes nor burns fuel, but the car keeps the throttle state it had (press up, then add down
  // and it keeps driving for free). So while both are held and the car is moving, burn fuel at the game's own
  // rate (1 per tick, 12 a second) as if the throttle were held. Runs whether or not the chaos timer is
  // running, and before the effects, so Infinite Fuel still tops the tank up afterwards.
  _guardFuelExploit(dtMs, active) {
    if (!active) return;
    try {
      if ((this.game.getKeyMask() & FUEL_KEYS) !== FUEL_KEYS) return;
      if (this.game.playerSpeed() < FUEL_GUARD_MIN_SPEED) return; // both keys at a standstill do nothing
      const fuel = this.game.getFuel();
      if (fuel != null && fuel > 0) this.game.setFuel(fuel - TICKS_PER_SECOND * dtMs / 1000);
    } catch (e) { /* game not ready */ }
  }

  // -- voting ---------------------------------------------------------------------
  newRound() {
    this.round++;
    this.votes.clear();
    const n = VOTE_OPTIONS;
    const pool = this.enabledEffects();
    const chosen = [];
    const candidates = [...pool];
    while (chosen.length < n && candidates.length) {
      const e = weightedPick(candidates, (x) => x.weight);
      chosen.push(e);
      candidates.splice(candidates.indexOf(e), 1);
    }
    // Alternate 1..n / n+1..2n between rounds so late votes for the previous
    // round can't land on the new one.
    const offset = (this.round % 2 === 0) ? n : 0;
    this.options = chosen.map((e, i) => ({ label: offset + i + 1, effectId: e.id }));
    this._dirty = true;
  }

  /** Register a chat vote. `choice` is the number typed in chat. */
  vote(voter, choice) {
    const idx = this.options.findIndex((o) => o.label === Number(choice));
    if (idx < 0) return false;
    this.votes.set(voter, idx);
    this._dirty = true;
    return true;
  }

  /** Handle a raw chat line; returns true if it was a valid vote. */
  handleChat(voter, text) {
    const m = /^\s*#?(\d{1,2})\s*$/.exec(text);
    return m ? this.vote(voter, Number(m[1])) : false;
  }

  voteCounts() {
    const counts = this.options.map(() => 0);
    for (const idx of this.votes.values()) counts[idx]++;
    return counts;
  }

  endCycle() {
    this.elapsedMs = 0;
    if (this.options.length) {
      const counts = this.voteCounts();
      const total = counts.reduce((a, b) => a + b, 0);
      let pickIdx;
      if (this.settings.mode !== "twitch" || total === 0) {
        pickIdx = Math.floor(Math.random() * this.options.length);
      } else if (this.settings.resolution === "proportional") {
        pickIdx = weightedPick(this.options.map((_, i) => i), (i) => counts[i]);
      } else {
        const max = Math.max(...counts);
        const top = counts.map((c, i) => (c === max ? i : -1)).filter((i) => i >= 0);
        pickIdx = top[Math.floor(Math.random() * top.length)];
      }
      const winner = this.options[pickIdx];
      this.dispatchEvent(new CustomEvent("voteresult", {
        detail: { round: this.round, winner: winner.effectId, counts, total },
      }));
      this.trigger(winner.effectId);
    }
    this.newRound();
  }

  // -- effects --------------------------------------------------------------------
  _invoke(effect, method, ctx, ...args) {
    if (typeof effect[method] !== "function") return;
    try {
      effect[method](ctx, ...args);
    } catch (err) {
      console.error(`[chaos] ${effect.id}.${method} failed:`, err);
      ctx.errors = (ctx.errors || 0) + 1;
      if (ctx.errors > 20 && method === "tick") {
        console.error(`[chaos] stopping ${effect.id} after repeated errors`);
        this.stopEffect(ctx);
      }
    }
  }

  /**
   * Start an effect now (also used by the "Run" buttons in the settings panel). An effect with `exclusive: "<group>"` never
   * runs together with another of its group (the cutscene-like ones: they stop time, take over the camera or the picture):
   * if one is running (or already waiting), it is queued and starts when the others are over (see _pumpQueue). Only one
   * of an effect is queued, unless it has stack "queue": then each trigger adds another to the queue.
   * Triggering an effect that is already running does what its `stack` says (see the top of this file).
   */
  trigger(effectId) {
    const effect = this.effects.get(effectId);
    if (!effect) throw new Error("unknown effect " + effectId);
    const group = effect.exclusive;
    if (group && (this.active.some((a) => a.effect.exclusive === group) || this.queue.some((id) => this.effects.get(id)?.exclusive === group))) {
      if (effect.stack === "queue" || !this.queue.includes(effectId)) {
        this.queue.push(effectId);
        this._dirty = true;
        this.dispatchEvent(new CustomEvent("effectqueue", { detail: { id: effectId, name: effect.name } }));
      }
      return;
    }
    this._start(effect);
  }

  // The first queued effect whose group is free starts, QUEUE_GAP_MS of running game time after the last one of the group ended
  // (the game gets a moment to settle: camera, pause, sound and the player's control are back before the next cutscene).
  _pumpQueue(dtMs) {
    if (!this.queue.length) { this._queueIdleMs = 0; return; }
    const busy = (g) => this.active.some((a) => a.effect.exclusive === g);
    if (this.queue.some((id) => busy(this.effects.get(id)?.exclusive))) this._queueIdleMs = 0;
    this._queueIdleMs += dtMs;
    if (this._queueIdleMs < QUEUE_GAP_MS) return;
    const i = this.queue.findIndex((id) => { const e = this.effects.get(id); return !e || !busy(e.exclusive); });
    if (i < 0) return;
    const [id] = this.queue.splice(i, 1);
    this._queueIdleMs = 0;
    this._dirty = true;
    const effect = this.effects.get(id);
    if (effect) this._start(effect);
  }

  _start(effect) {
    const effectId = effect.id;
    const durationMs = Math.max(0, effect.duration * 1000);
    if (effect.stack === "extend" && durationMs > 0) {
      // already running: it just lasts longer (the effect carries on as it is; start() is not called again)
      const running = this.active.find((a) => a.effect.id === effectId);
      if (running) {
        const ctx = running.ctx;
        ctx.durationMs += durationMs;
        ctx.remainingMs = Math.max(0, ctx.durationMs - ctx.elapsedMs);
        this._invoke(effect, "extend", ctx, durationMs);
        this._noteStarted(effect);
        return;
      }
    } else if (effect.stack !== "multi") {
      this.stopEffect(effectId); // re-triggering restarts the timer
    }
    const ctx = {
      bridge: this.bridge, game: this.game, engine: this, effect, key: `${effectId}#${++this._uid}`,
      state: {}, durationMs, elapsedMs: 0, remainingMs: durationMs,
      log: (...a) => console.log(`[chaos:${effect.id}]`, ...a),
    };
    this._invoke(effect, "start", ctx);
    if (durationMs > 0) {
      this.active.push({ effect, ctx });
    } else {
      this._invoke(effect, "stop", ctx);
    }
    this._noteStarted(effect);
  }

  _noteStarted(effect) {
    this.history.unshift({ id: effect.id, name: effect.name, at: Date.now() });
    this.history.length = Math.min(this.history.length, 10);
    this._dirty = true;
    this.dispatchEvent(new CustomEvent("effectstart", { detail: { id: effect.id, name: effect.name } }));
  }

  /** The running activations (their ctx) of an effect: more than one only for an effect with stack "multi". */
  instances(effectId) {
    return this.active.filter((a) => a.effect.id === effectId).map((a) => a.ctx);
  }

  /**
   * Stops a running effect. A ctx stops that one activation (what an effect calls to end itself); an effect id stops every
   * activation of the effect.
   */
  stopEffect(target) {
    if (typeof target === "string") {
      for (const ctx of this.instances(target)) this.stopEffect(ctx);
      return;
    }
    const i = this.active.findIndex((a) => a.ctx === target);
    if (i < 0) return;
    const [entry] = this.active.splice(i, 1);
    this._invoke(entry.effect, "stop", entry.ctx);
    this._dirty = true;
    this.dispatchEvent(new CustomEvent("effectstop", { detail: { id: entry.effect.id } }));
  }

  stopAll() {
    this.queue.length = 0;     // nothing waiting starts after a stop-all / the end of the race
    this._queueIdleMs = 0;
    for (const a of [...this.active]) this.stopEffect(a.ctx);
  }

  setPaused(p) {
    this.manualPause = !!p;
    this._dirty = true;
  }

  // -- state for HUD / overlay ------------------------------------------------------------
  snapshot() {
    const counts = this.voteCounts();
    const total = counts.reduce((a, b) => a + b, 0);
    return {
      sentAt: Date.now(),
      mode: this.settings.mode,
      resolution: this.settings.resolution,
      round: this.round,
      cycleMs: this.cycleMs,
      remainingMs: Math.max(0, this.cycleMs - this.elapsedMs),
      running: this.timerRunning,
      racing: this.racing,
      paused: this.manualPause || this.gamePaused,
      totalVotes: total,
      options: this.options.map((o, i) => ({
        label: o.label,
        id: o.effectId,
        name: this.effects.get(o.effectId)?.name ?? o.effectId,
        votes: counts[i],
        pct: total ? Math.round((counts[i] / total) * 100) : 0,
      })),
      active: this.active.map((a) => ({
        id: a.effect.id,
        key: a.ctx.key,
        name: a.effect.name,
        durationMs: a.ctx.durationMs,
        remainingMs: a.ctx.remainingMs,
      })),
      history: this.history.slice(0, 5),
    };
  }
}
