// Leaky Fuel Tank - the car burns fuel MULTIPLIER times faster.
//
// The game decrements RGameClient.oil by 1 per tick while you accelerate or
// brake. Every frame we look at how much the game consumed since our last
// look and remove (MULTIPLIER - 1) times that amount on top, so the effect
// follows the game's own consumption rules (no drain while coasting).

const MULTIPLIER = 2;

export default {
  id: "fuel_leak",
  name: "Leaky Fuel Tank",
  duration: 30,

  start(ctx) {
    ctx.state.last = ctx.game.getFuel();
  },

  tick(ctx) {
    const fuel = ctx.game.getFuel();
    const last = ctx.state.last;
    if (fuel == null || !ctx.game.isRacing()) {
      ctx.state.last = fuel;
      return;
    }
    if (last != null && fuel < last) {
      const extra = (last - fuel) * (MULTIPLIER - 1);
      ctx.state.last = ctx.game.setFuel(fuel - extra);
    } else {
      ctx.state.last = fuel; // refuelled (pickup) or idle
    }
  },
};
