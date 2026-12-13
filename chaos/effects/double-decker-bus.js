// UK import - the player's car is swapped for a red double-decker bus.
//
// * Body: the car's mesh is replaced by a procedural bus (bus-model.js) through
//   chaosmod.CarPhysics.applyBody(); restoreBody() puts the original back. Wheels move to
//   the bus axles and grow a bit.
// * Slow and sluggish: lower top speed, much weaker acceleration, and less rolling drag so
//   it still creeps up to that top speed, just slowly (the real top speed is where the
//   engine force balances rolling drag, see hyper-speed.js).
// * Top-heavy: the physics layer works out how much grip the tyres have from the car's
//   top speed (chaosPhys.baseMaxVel). A bus can't corner like a car, so that figure is set
//   well below the bus's real top speed. Near top speed, steering hard then slides the bus
//   and, with the overspeed rollover, tips it over (see "Overspeed rollover" in CHAOS.md).
// * A bus that has turned over is respawned on the track (the game's own "return to track").
//
// A new race creates a new car with the normal values, so everything is re-applied per frame
// when the bus body is missing, like Hyper Speed. stop() restores the car that is still active.

import { buildBus } from "./bus-model.js";

const BUS = {
  maxVel: 0.62,        // x top speed cap
  accel: 0.2,          // x engine acceleration
  rollFricScale: 0.3,  // rolling drag scale (physics layer); lets it reach the cap, slowly
  turn: 0.9,           // x steering rate
  gripSpeed: 95,       // "top speed" the grip limit is worked out from (a car's is 300)
  respawnDelayMs: 1200, // lying on its side/roof before it is put back on the track
};

const PHYS = "chaosmod.CarPhysics";
let model = null;

function apply(ctx) {
  const { bridge, game, state } = ctx;
  if (bridge.get(game.player("chaosPhys.bodyOn")) === true) return;
  if (bridge.num(game.player("m_MaxVel"), 0) <= 0) return;   // no car yet

  if (!model) model = buildBus();
  const ok = bridge.call(`${PHYS}::applyBodyPlayer`, [model.verts, model.tris, model.palette, model.wheels]);
  if (ok !== true) {
    if (!state.warned) ctx.log?.("bus body failed: " + game.getPhysics("lastError"));
    state.warned = true;
    return;
  }

  // car values: remember the normal ones of this car, then make it a bus
  const base = {
    maxVel: bridge.num(game.player("m_MaxVel")),
    accel: bridge.num(game.player("m_Accel")),
    turn: bridge.num(game.player("m_TurnFact")),
  };
  state.base = base;
  bridge.set(game.player("m_MaxVel"), base.maxVel * BUS.maxVel);
  bridge.set(game.player("m_Accel"), base.accel * BUS.accel);
  bridge.set(game.player("m_TurnFact"), base.turn * BUS.turn);
  // the physics layer was created by applyBody() with the normal top speed; lower it
  bridge.set(game.player("chaosPhys.baseMaxVel"), BUS.gripSpeed);
  bridge.set(game.player("chaosPhys.prevCap"), BUS.gripSpeed);
  state.busMaxVel = base.maxVel * BUS.maxVel;
}

export default {
  id: "double_decker_bus",
  name: "UK import",
  duration: 30,
  stack: "extend",           // triggered again while it runs: the time is added

  start(ctx) {
    ctx.state.base = null;
    ctx.state.overMs = 0;
    ctx.state.respawned = false;
    const prev = ctx.game.getPhysics("rollFricScale");
    ctx.state.prevFricScale = typeof prev === "number" ? prev : 1;
    ctx.game.setPhysics("rollFricScale", BUS.rollFricScale);
    apply(ctx);
  },

  tick(ctx, dtMs) {
    apply(ctx);
    const { bridge, game, state } = ctx;
    if (!game.isRacing()) return;

    // Turned over (on its side or roof): put the bus back on the track after a short wait.
    const over = bridge.num(`${PHYS}::player.over`, 0);
    if (over > 0 && bridge.get(game.player("isCarOut")) !== true) {
      state.overMs += dtMs;
      if (state.overMs >= BUS.respawnDelayMs && !state.respawned) {
        state.respawned = true;
        game.returnToTrack();
      }
    } else if (over <= 0) {
      state.overMs = 0;
      state.respawned = false;
    }
  },

  stop(ctx) {
    const { bridge, game, state } = ctx;
    game.setPhysics("rollFricScale", state.prevFricScale ?? 1);
    if (bridge.get(game.player("chaosPhys.bodyOn")) !== true) return;   // new car, nothing to undo
    bridge.call(`${PHYS}::restoreBodyPlayer`, []);
    const b = state.base;
    if (b) {
      bridge.set(game.player("m_MaxVel"), b.maxVel);
      bridge.set(game.player("m_Accel"), b.accel);
      bridge.set(game.player("m_TurnFact"), b.turn);
      bridge.set(game.player("chaosPhys.baseMaxVel"), b.maxVel);
      bridge.set(game.player("chaosPhys.prevCap"), b.maxVel);
    }
  },
};
