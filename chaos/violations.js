// Violations: the game's "collision" pop-up (the policewoman with a whistle; each one takes a share off the health bar and the
// game ends after the sixth, see tools/violations.py). Bumping a wall or a parked car in Pyongyang already counts. This reports
// the rest, as the same thing:
//   * bumping a Heavy Traffic car (heavy-traffic.js)        - no text, like a parked car
//   * being hit by an RPG rocket (assault.js)               - "Quit fooling around!"
//   * being hit by a TOW missile (ambush.js)                - "Citizen, dodge the missiles!"; bumping its M150 is like a traffic car
//   * driving over a spike strip (spike-strip.js)           - no pop-up at all (reportSilent: health and counter only)
//   * flipping the car, by whatever means (watched here)    - "Citizen, you are breaking the car!"
//   * a wheel coming off (Pot Holes, fuel barrels; WheelCrash.trigger) - "Citizen, your wheel fell off!"
//   * going out of bounds (watched here: the game's own ReturnToTrack; an effect's reset via game.returnToTrack() is not one)
//                                                            - "Citizen, stay on the road!"
// Effects call `engine.violations.report(kind, text)`. Reports are queued and shown one at a time, MIN_GAP_MS apart, so two
// at once (an RPG hit that also rolls the car) both count and both messages get read. Nothing is reported in the test arena
// (collisions are off there), and a queued report is dropped if the race ends first. Event: `violation` ({ kind, text, count }).

const MIN_GAP_MS = 1500;       // between two pop-ups
const MAX_QUEUED = 4;
const OWN_RETURN_MS = 1000;    // an isCarOut within this time of an effect's own ReturnToTrack is not "out of bounds"
const FLIP_MUTE_MS = 4000;    // after muteFlip(): a flip starting within this time is not reported

export class Violations {
  constructor(engine) {
    this.engine = engine;
    this.queue = [];           // [{ kind, text }]
    this.count = 0;            // reported in this race
    this._last = -1e9;
    this._over = false;        // the car was over (on its side / roof / tumbling) at the last look
    this._out = false;         // the game was putting the car back on the track at the last look
    this._muteUntil = 0;       // a flip before this time is not reported (see muteFlip)
    this._wasRacing = false;
  }

  /** Queue a violation. `kind` is for the log / event; `text` is the pop-up's message ("" = none). */
  report(kind, text = "", messageMs = 0) {
    if (this.queue.length >= MAX_QUEUED) return false;
    this.queue.push({ kind, text, frames: messageMs > 0 ? Math.round(messageMs / 50) : undefined });
    return true;
  }

  /** Queue a violation that counts (health, counter, game over) but shows no pop-up (game.silentViolation). */
  reportSilent(kind) {
    if (this.queue.length >= MAX_QUEUED) return false;
    this.queue.push({ kind, text: "", silent: true });
    return true;
  }

  /** The flip that is about to happen is already being reported as something else (a PIT): it doesn't count a second time. */
  muteFlip(ms = FLIP_MUTE_MS) {
    this._muteUntil = performance.now() + ms;
  }

  /** Called every frame by the engine. `active` = racing and not paused. */
  update(now, racing, active) {
    if (racing !== this._wasRacing) {              // a new race (or leaving one) starts from zero
      this._wasRacing = racing;
      this.queue = [];
      this.count = 0;
      this._over = false;
      this._out = false;
    }
    if (!active) return;
    const { game, bridge } = this.engine;
    // a flip: the physics layer's `over` goes from 0 to 1 when the body passes 90 degrees; it stays > 0 until the car has landed on its wheels
    const over = bridge.num(`chaosmod.CarPhysics::player.over`, 0) > 0;
    if (over && !this._over && bridge.get(game.player("isCarOut")) !== true && now >= this._muteUntil) this.report("flip", "Citizen, you are breaking the car!");
    this._over = over;

    // out of bounds: the game puts the car back on the track (isCarOut goes from false to true) without any of our effects asking for it
    const out = bridge.get(game.player("isCarOut")) === true;
    if (out && !this._out && now - (game.lastOwnReturn ?? -1e9) > OWN_RETURN_MS) this.report("out", "Citizen, stay on the road!");
    this._out = out;

    if (!this.queue.length || now - this._last < MIN_GAP_MS) return;
    const v = this.queue.shift();
    this._last = now;
    this.count++;
    if (v.silent) game.silentViolation();
    else game.violation(v.text, v.frames);
    this.engine.dispatchEvent(new CustomEvent("violation", { detail: { kind: v.kind, text: v.text, count: this.count, silent: !!v.silent } }));
  }
}
