// The horn (Space): tracks whether it is held, and fixes the game's horn dying when an arrow key is pressed meanwhile.
//
// The game's horn is RGameClient.KeyDownHandler -> RCar.PlayHornkSound, which starts the 0.52 s 'honk' clip once per
// Space keydown, and the game keeps no key bit for it (KeyMask only has the arrows). The horn only sounds continuous
// because the OS auto-repeats the held Space key (~30 keydowns a second), each starting the clip again. Pressing an arrow
// key hands the auto-repeat to that key, and the OS never gives it back to Space (not even when the arrow is released),
// so the horn stopped within half a second although Space was still held.
//
// Fix: once another key has been pressed while Space is held, the page goes on calling PlayHornkSound itself at the
// rate Space was repeating at (measured from its repeat events; REPEAT_MS until it has repeated), until Space is
// released. Until then the game's own repeats play the horn and the page does nothing, so it sounds exactly as before.
// The call goes through the same checks KeyDownHandler makes (racing, not in the weapon view) and PlayHornkSound makes
// its own (sound on, no bonus / autopilot / booster, not beaten, stopped or off the track).

const REPEAT_MS = 33;               // Windows' default key repeat rate (~30/s), until Space's own rate is known
const POLL_MS = 10;

const isSpace = (e) => e.code === "Space" || e.key === " " || e.keyCode === 32;
// Typing a space in the settings panel is not honking.
const isEditable = (t) => !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName ?? ""));

class Horn {
  constructor() {
    this.held = false;              // Space is held (read by effects, e.g. honk-boost.js)
    this.interrupted = false;       // another key was pressed since, so the OS no longer repeats Space
    this.repeatMs = REPEAT_MS;
    this.lastHonk = 0;              // performance.now() of the last horn start (the game's or ours)
    this.lastRepeat = 0;            // timeStamp of the last Space keydown, for the repeat rate
    this.fills = 0;                 // horns started by the page (for tests)
    this.game = null;
    // An effect can take Space for itself (NOS Nitro: the nitro button): `claim(event)` is asked about every new Space press (not about
    // auto-repeats) and returns true to take it. A claimed press never reaches the game (no horn) nor honk boosting, and neither do its
    // auto-repeats and its release; the press that follows the release is the horn again unless it is claimed too.
    this.claim = null;
    this.swallowing = false;        // a claimed Space is still held
  }

  attach(game) {
    if (this.game) return;
    this.game = game;
    window.addEventListener("keydown", (e) => this._down(e), true);
    window.addEventListener("keyup", (e) => this._up(e), true);
    window.addEventListener("blur", () => this._release());
    setInterval(() => this._tick(), POLL_MS);
  }

  _down(e) {
    if (isEditable(e.target)) return;
    if (!isSpace(e)) {
      if (this.held && !e.repeat) this.interrupted = true;
      return;
    }
    if (this.swallowing || (!e.repeat && this._claimed(e))) {
      this.swallowing = true;
      this._swallow(e);
      return;
    }
    const now = performance.now();
    if (e.repeat && this.held) {
      const dt = e.timeStamp - this.lastRepeat;
      if (dt > 10 && dt < 200) this.repeatMs = this.repeatMs * 0.7 + dt * 0.3;
    } else if (!this.held) {
      this.interrupted = false;
    }
    this.held = true;
    this.lastRepeat = e.timeStamp;
    this.lastHonk = now;            // the game starts the horn on this keydown
  }

  _up(e) {
    if (!isSpace(e)) return;
    if (this.swallowing) { this.swallowing = false; this._swallow(e); }
    this._release();
  }

  _claimed(e) {
    try { return !!this.claim?.(e); } catch (err) { console.error("[chaos] horn claim failed:", err); return false; }
  }

  // (the game listens on window in the bubbling phase, so stopping the event here, in the capturing phase, keeps it from the game)
  _swallow(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  _release() {
    this.held = false;
    this.interrupted = false;
    this.swallowing = false;
  }

  _tick() {
    if (!this.held || !this.interrupted || !this.game) return;
    const now = performance.now();
    if (now - this.lastHonk < this.repeatMs) return;
    // keep the cadence (a late poll doesn't push the next horn later); start afresh after a gap
    this.lastHonk = now - this.lastHonk > 2 * this.repeatMs ? now : this.lastHonk + this.repeatMs;
    const game = this.game;
    try {
      if (!game.isRacing()) return;
      if (game.bridge.get(game.client("weaponView.currentState")) === "completWeaponView") return;   // RWeaponView.STATE_COMPLETVIEW
      game.bridge.call(game.player("PlayHornkSound"), []);
      this.fills++;
    } catch (err) { /* game not ready */ }
  }
}

export const horn = new Horn();
