// Thin wrapper around the ExternalInterface callbacks that tools/patch.py
// injects into the game (chaosmod.ChaosBridge).
//
// Paths are dot-separated property chains:
//   "numChildren"                                  -> relative to the game root sprite
//   "RockRacer::GameCommon.GameClient.oil"          -> start at a class (static members)
//   "player.RGameClient::RENDER_PLAYING"            -> fully-qualified class names work too
// Objects come back as strings like "@player::RGameClient"; only primitives
// and plain arrays/objects cross the bridge as values.

export class Bridge {
  constructor(player) {
    this.player = player;
    this.ready = typeof player.chaosGet === "function";
    this.lastError = null;
    this.logErrors = false;
  }

  /** Resolves once the patched SWF has registered its callbacks. */
  static async attach(player, timeoutMs = 60000) {
    const t0 = performance.now();
    while (typeof player.chaosGet !== "function") {
      if (performance.now() - t0 > timeoutMs) {
        throw new Error("Chaos bridge not found - is PYracer_chaos.swf loaded? (run tools/patch.py)");
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return new Bridge(player);
  }

  _check(result) {
    if (result === null || result === undefined) {
      const err = this.player.chaosError();
      if (err) {
        this.lastError = err;
        if (this.logErrors) console.warn("[chaos bridge]", err);
      }
    }
    return result;
  }

  /** Read a value. Returns null (and sets lastError) if the path is invalid. */
  get(path) {
    return this._check(this.player.chaosGet(path));
  }

  /** Read a number; returns `fallback` for null/NaN/non-numbers. */
  num(path, fallback = null) {
    const v = this.get(path);
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
  }

  /** Write a value. Returns true on success. */
  set(path, value) {
    return this._check(this.player.chaosSet(path, value)) === true;
  }

  /** Call a method: call("RockRacer::GameCommon.GameClient.addOil", []) */
  call(path, args = []) {
    return this._check(this.player.chaosCall(path, args));
  }

  /** describeType() XML of whatever the path points to - handy in the console. */
  describe(path = "") {
    return this._check(this.player.chaosDescribe(path));
  }

  /** Console helper: list fields/methods of an object as a compact table. */
  inspect(path = "") {
    const xml = this.describe(path);
    if (!xml) return null;
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    const rows = [];
    for (const tag of ["variable", "constant", "accessor", "method"]) {
      for (const el of doc.querySelectorAll(`type > ${tag}, type > factory > ${tag}`)) {
        const name = el.getAttribute("name");
        const isStatic = el.parentNode.nodeName === "type";
        let value = "";
        if (tag !== "method") {
          const v = this.get((path ? path + "." : "") + name);
          value = typeof v === "object" ? JSON.stringify(v) : v;
        }
        rows.push({ name, kind: (isStatic ? "static " : "") + tag, type: el.getAttribute("type") || el.getAttribute("returnType"), value });
      }
    }
    console.table(rows);
    return rows.length;
  }
}
