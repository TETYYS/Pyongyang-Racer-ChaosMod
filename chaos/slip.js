// The "slippery tyres" physics (CarPhysics `slip` + `slipYaw`, see tools/carphysics.py) shared by every effect that wants it:
// Slippery Road holds it for its whole duration, a successful PIT manoeuvre of Police Chase for a few seconds. They can overlap,
// so the normal values are remembered when the first holder takes it and put back when the last one lets go.

/** The tyre values: no grip to speak of, and the tail steps out so a slide snowballs until the driver counter-steers. */
export const ICE = {
  slip: 0.93,    // 0 = normal tyres, 1 = frictionless (self-correction is only ~6% of the slide per tick)
  slipYaw: 16,   // tail-out: degrees per tick when sliding at top speed. A slide grows ~12%/tick (doubling in ~6 ticks, ~3x the original) until you counter-steer; over-steering swings it the other way
};

const holders = new Set();
let saved = null;

export function acquireSlip(game, who) {
  if (holders.has(who)) return;
  if (holders.size === 0) {
    saved = {};
    for (const key of Object.keys(ICE)) saved[key] = game.getPhysics(key);
  }
  holders.add(who);
  for (const [key, value] of Object.entries(ICE)) game.setPhysics(key, value);
}

export function releaseSlip(game, who) {
  if (!holders.delete(who) || holders.size > 0) return;
  for (const [key, value] of Object.entries(saved || {})) game.setPhysics(key, typeof value === "number" ? value : 0);
  saved = null;
}

export const slipHeld = (who) => holders.has(who);
