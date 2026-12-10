// Vehicles other than the player's that something can destroy (an RPG rocket, see assault.js).
//
// An effect that has cars registers a provider in start() and removes it in stop():
//   engine.targets.provide(effectId, (ctx) => [{ key, x, z, hx, hz, halfLen, halfWid, hit(rocketCtx) }, ...])
// The provider is called whenever something wants to know where the vehicles are, so it can read the effect's current state.
//   key       - stable identity of the vehicle (its state object), to follow it from one frame to the next
//   x, z      - centre; hx, hz - unit heading; halfLen, halfWid - half the body's size
//   hit()     - called once when the vehicle is destroyed; the effect removes it (and ends itself if the vehicle was the point of it)

export class Targets {
  constructor(engine) {
    this.engine = engine;
    this.providers = new Map();       // owner id -> function returning the owner's vehicles
  }

  provide(owner, fn) {
    this.providers.set(owner, fn);
  }

  withdraw(owner) {
    this.providers.delete(owner);
  }

  /** Every registered vehicle now: [{ owner, key, x, z, hx, hz, halfLen, halfWid, hit }]. */
  all() {
    const out = [];
    for (const [owner, fn] of this.providers) {
      let list = [];
      try { list = fn() || []; } catch (e) { console.warn("[chaos] targets of", owner, e); }
      for (const t of list) out.push({ owner, ...t });
    }
    return out;
  }
}
