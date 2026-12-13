// More Fuel - fuel barrels keep turning up on the road a little way ahead of the car.
//
// Once a second there's a chance a barrel is dropped on the track a couple of
// seconds ahead (game.spawnBarrel follows the track's waypoint path, so it works
// around bends). Nothing is spawned beyond that horizon, and when the effect ends
// the barrels that were never collected are hidden, so no stray barrels are left
// on the road afterwards.

const CHANCE = 0.4;        // per check
const CHECK_MS = 1000;
const AHEAD_SECONDS = 2;   // how far ahead of the car, at its current speed
const MIN_AHEAD = 4500;    // ...but never closer / further than this (game units; top speed is
const MAX_AHEAD = 12000;   //    3600 units/s and the waypoints are ~15000 apart)
const SPREAD = 450;        // random sideways offset from the racing line (the road is wider)

export default {
  id: "more_fuel",
  name: "More Fuel",
  duration: 20,
  stack: "extend",           // triggered again while it runs: the time is added

  start(ctx) {
    ctx.state.acc = CHECK_MS; // first check right away
    ctx.game.clearBarrels();
  },

  tick(ctx, dtMs) {
    if (!ctx.game.isRacing()) return;
    ctx.state.acc += dtMs;
    if (ctx.state.acc < CHECK_MS) return;
    ctx.state.acc -= CHECK_MS;
    if (Math.random() >= CHANCE) return;

    const ahead = Math.max(MIN_AHEAD, Math.min(MAX_AHEAD, ctx.game.playerSpeed() * AHEAD_SECONDS));
    const dist = ahead * (0.8 + Math.random() * 0.4);
    const side = (Math.random() * 2 - 1) * SPREAD;
    // a spot can be off the road (corner of the map); try the racing line itself once
    if (!ctx.game.spawnBarrel(dist, side)) ctx.game.spawnBarrel(dist, 0);
  },

  stop(ctx) {
    ctx.game.clearBarrels();
  },
};
