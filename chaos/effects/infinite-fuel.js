// Infinite Fuel - the tank (or battery, with Chinese import) never runs down, so there's no need to pick up
// fuel barrels or to charge at the poles.
//
// The game takes 1 fuel per tick (12/s) while the throttle or brake is held. Every frame the tank is topped
// up again, so it never drops by more than one tick's worth and the HUD gauge stays on full (game.setFuel
// also redraws the gauge, which the game only does itself when it burns fuel). Anything else that spends fuel
// (Leaky Fuel Tank, the Chinese import's extra drain, a barrel crash, the police bribe) is paid back the
// same way, so with this on none of them cost anything. When it ends the tank is simply left full.

export default {
  id: "infinite_fuel",
  name: "Infinite Fuel",
  duration: 10,
  stack: "extend",           // triggered again while it runs: the time is added

  start(ctx) {
    fill(ctx);
  },

  tick(ctx) {
    fill(ctx);
  },
};

function fill({ game }) {
  const fuel = game.getFuel();
  if (fuel == null) return;
  if (fuel < game.getMaxFuel()) game.setFuel(game.getMaxFuel());
}
