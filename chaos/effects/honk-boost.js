// Honk Boosting - while the player holds the horn (Space), the car gets the Hyper Speed boost: its top speed is
// SPEED_MULTIPLIER times the normal value and the rolling drag is divided by the same factor, so it can really reach it
// (see hyper-speed.js for why both are needed). Acceleration is unchanged, so the throttle still has to be held; the
// horn only lifts the limit. The grip limit stays at the normal car's (chaosPhys.baseMaxVel is not touched), so a car
// boosted past its normal top speed slides and tips in hard turns, as with Hyper Speed.
//
// The horn: the game plays its honk on Space but keeps no key bit for it, so the page tracks Space itself (chaos/horn.js,
// which also keeps the horn sounding when an arrow key is pressed while it is held).
//
// Letting go: the game clamps the speed hard to m_MaxVel every tick (VelocityControl scaleBy), so dropping the cap back
// at once would stop a 3x car dead in one tick. Instead the cap follows the car's speed down by RELEASE_DECEL per second
// until it is back at the normal value; the drag is normal again as soon as the horn is released.
//
// Stacking: with Hyper Speed active this effect stands by (both would multiply m_MaxVel and keep re-multiplying each
// other's value). With the UK import / Electric Vehicle it multiplies their top speed, like Hyper Speed does.

import { horn } from "../horn.js";

const SPEED_MULTIPLIER = 3;
const RELEASE_DECEL = 400;          // m_MaxVel units (per game tick) the cap drops per second after the horn is released

function hyperActive(ctx) {
  return (ctx.engine?.active ?? []).some((a) => a.effect.id === "hyper_speed");
}

function boostFriction(ctx) {
  const { game, state } = ctx;
  if (state.fricWritten != null) return;
  const prev = game.getPhysics("rollFricScale");
  state.fricPrev = typeof prev === "number" ? prev : 1;
  state.fricWritten = state.fricPrev / SPEED_MULTIPLIER;
  game.setPhysics("rollFricScale", state.fricWritten);
}

function restoreFriction(ctx) {
  const { game, state } = ctx;
  if (state.fricWritten == null) return;
  // Put it back only if nobody changed it meanwhile (e.g. the bus started or ended while honking).
  if (game.getPhysics("rollFricScale") === state.fricWritten) game.setPhysics("rollFricScale", state.fricPrev);
  state.fricWritten = null;
}

function writeCap(ctx, v) {
  ctx.bridge.set(ctx.game.player("m_MaxVel"), v);
  ctx.state.written = v;
}

export default {
  id: "honk_boost",
  name: "Honk Boosting",
  duration: 20,
  stack: "extend",           // triggered again while it runs: the time is added

  start(ctx) {
    const { state } = ctx;
    Object.assign(state, { honk: false, base: null, written: null, fricPrev: 1, fricWritten: null });
  },

  tick(ctx, dtMs) {
    const { bridge, game, state } = ctx;
    state.honk = horn.held;
    if (hyperActive(ctx)) {
      // Hyper Speed owns the top speed and drag now (and took our normal values as its own, see hyper-speed.js): hands off.
      state.written = null;
      state.fricWritten = null;
      return;
    }
    const cur = bridge.num(game.player("m_MaxVel"));
    if (cur == null || cur <= 0) return;                     // no car yet
    // Not our value: a new car (new race / restart) or another effect changed the top speed. That is the normal value now.
    if (state.written == null || cur !== state.written) {
      state.base = cur;
      state.written = null;
    }

    const boosting = state.honk && game.isRacing()
      && bridge.get(game.player("isCarOut")) !== true
      && bridge.get(game.player("chaosPhys")) != null;        // physics layer exists, so its grip copy stays at the normal speed

    if (boosting) {
      boostFriction(ctx);
      const target = state.base * SPEED_MULTIPLIER;
      if (cur !== target) writeCap(ctx, target);
      return;
    }

    restoreFriction(ctx);
    if (state.written == null) return;
    // Released: ease the cap down with the car's speed instead of clamping it to the normal top speed in one tick.
    const speed = game.playerSpeed() / 12;                    // per game tick, like m_MaxVel
    const next = Math.min(state.written, speed) - RELEASE_DECEL * (dtMs ?? 50) / 1000;
    if (next <= state.base) {
      writeCap(ctx, state.base);
      state.written = null;
    } else {
      writeCap(ctx, next);
    }
  },

  stop(ctx) {
    const { bridge, game, state } = ctx;
    restoreFriction(ctx);
    // Put the normal top speed back only on the car that still has our value (a new race's car already has the normal one).
    if (state.written != null && bridge.num(game.player("m_MaxVel")) === state.written) {
      bridge.set(game.player("m_MaxVel"), state.base);
    }
  },
};
