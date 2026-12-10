// Sound effects for the effects (the game's own audio lives inside the Flash player; this is separate Web Audio).
// Static files only: the clips are fetched from chaos/assets and decoded once.
//
//   sounds.load("rpg_fire")                     // optional: start fetching early
//   sounds.play("rpg_fire", { gain: 0.9 })      // fire and forget (does nothing if the browser has not allowed audio yet)

const BASE = new URL("./assets/", import.meta.url);

class Sounds {
  constructor() {
    this.ctx = null;
    this.buffers = new Map();       // name -> Promise<AudioBuffer | null>
    this.master = 1;
  }

  #context() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try { this.ctx = new AC(); } catch (e) { return null; }
    }
    if (this.ctx.state === "suspended") this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  /** Seconds between a sample being played and being heard (the output latency the browser reports; 0 if it doesn't). */
  latency() {
    return this.ctx ? (this.ctx.outputLatency || this.ctx.baseLatency || 0) : 0;
  }

  /** Fetches and decodes `name`.wav (or `name` as it is if it has an extension, e.g. "police_siren.mp3"). Resolves null (never rejects) if that fails. */
  load(name) {
    if (!this.buffers.has(name)) {
      const ctx = this.#context();
      const p = !ctx ? Promise.resolve(null)
        : fetch(new URL(/\.\w+$/.test(name) ? name : name + ".wav", BASE))
          .then((r) => { if (!r.ok) throw new Error(name + ".wav: " + r.status); return r.arrayBuffer(); })
          .then((data) => new Promise((ok, fail) => ctx.decodeAudioData(data, ok, fail)))
          .catch((e) => { console.warn("[chaos] sound:", e); return null; });
      this.buffers.set(name, p);
    }
    return this.buffers.get(name);
  }

  /**
   * Plays a clip now (if it is already decoded) or as soon as it is. `gain` 0..1, `rate` 1 = normal pitch, `offset` = seconds into
   * the clip to start at, `delay` = seconds from now to start it, scheduled on the audio clock (exact, whatever the frame rate).
   * There is no doppler or 3D panning: a clip plays as it was recorded.
   * `onStart(heardAtMs)` runs when playback begins: heardAtMs is the performance.now() time at which the start of the clip
   * is heard (the output latency included), for lining visuals up with the sound.
   * Returns { stop(), stopIn(s), setRate(r), played(), position() }: stop() cuts the clip off (or keeps it from starting), stopIn() s from now; setRate() changes the
   * speed (and pitch) from now on; played() = the second of the clip sent to the output so far (where stop() cuts it), position() = the
   * second being heard now (output latency taken off; negative before it is heard); both null until it has started.
   */
  play(name, { gain = 1, rate = 1, offset = 0, delay = 0, onStart = null } = {}) {
    const ctx = this.#context();
    const handle = {
      src: null, stopped: false, rate, pos0: offset, t0: 0,
      stop() { this.stopped = true; try { this.src?.stop(); } catch (e) { /* not started */ } },
      // cuts it off `sec` seconds from now, on the audio clock (exact, whatever the frame rate)
      stopIn(sec) { if (this.src && ctx) try { this.src.stop(ctx.currentTime + Math.max(0, sec)); } catch (e) { /* stopped already */ } },
      // clip time played so far = pos0 + (now - t0) * rate, re-based at every rate change
      setRate(r) {
        if (this.src && ctx) { this.pos0 += (ctx.currentTime - this.t0) * this.rate; this.t0 = ctx.currentTime; this.src.playbackRate.value = r; }
        this.rate = r;
      },
      played() {
        if (!this.src || !ctx) return null;
        return this.pos0 + (ctx.currentTime - this.t0) * this.rate;
      },
      position() {
        const p = this.played();
        return p == null ? null : p - (ctx.outputLatency || ctx.baseLatency || 0) * this.rate;
      },
    };
    if (!ctx) return handle;
    const asked = performance.now();
    this.load(name).then((buf) => {
      if (!buf || handle.stopped) return;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.playbackRate.value = handle.rate;
      const g = ctx.createGain();
      g.gain.value = Math.max(0, Math.min(1.5, gain * this.master));
      src.connect(g).connect(ctx.destination);
      handle.src = src;
      const late = Math.max(0, (performance.now() - asked) / 1000);       // (decoding may have taken a moment)
      handle.t0 = ctx.currentTime + Math.max(0, delay - late);
      handle.pos0 = offset + Math.max(0, late - delay) * handle.rate;
      src.start(handle.t0, Math.max(0, Math.min(buf.duration, handle.pos0)));
      onStart?.(performance.now() + (handle.t0 - ctx.currentTime + this.latency()) * 1000);
    });
    return handle;
  }

  /**
   * Plays a clip in a loop until stop() is called. Returns { setGain(g), stop() }.
   * The loop is muted (not stopped) when setGain() has not been called for STALE_MS: an effect whose tick is not running
   * (the game is paused) goes quiet by itself.
   */
  loop(name, { gain = 1 } = {}) {
    const STALE_MS = 400;
    const handle = { src: null, g: null, gain, stopped: false, last: performance.now(), timer: 0 };
    const apply = () => {
      if (!handle.g) return;
      const quiet = performance.now() - handle.last > STALE_MS;
      handle.g.gain.value = quiet ? 0 : Math.max(0, Math.min(1.5, handle.gain * this.master));
    };
    const ctx = this.#context();
    if (!ctx) return { setGain() {}, stop() {} };
    this.load(name).then((buf) => {
      if (!buf || handle.stopped) return;
      handle.src = ctx.createBufferSource();
      handle.src.buffer = buf;
      handle.src.loop = true;
      handle.g = ctx.createGain();
      apply();
      handle.src.connect(handle.g).connect(ctx.destination);
      handle.src.start();
    });
    handle.timer = setInterval(apply, 150);
    return {
      setGain: (g) => { handle.gain = g; handle.last = performance.now(); apply(); },
      stop: () => {
        handle.stopped = true;
        clearInterval(handle.timer);
        try { handle.src?.stop(); } catch (e) { /* not started */ }
        handle.src?.disconnect();
      },
    };
  }
}

export const sounds = new Sounds();
