// Slippery Road - the tyres barely grip. The car drifts at ANY steering angle
// (no threshold), keeps sliding for a moment after you straighten up, and its
// tail steps out a little, so you have to ease off or counter-steer.
//
// Works through the always-on car physics (chaosmod.CarPhysics, see
// tools/carphysics.py): `slip` gives back part of the sideways speed the game
// would normally cancel every tick, `slipYaw` turns the nose into the slide.
// Left alone, a slide keeps building (and past a drift angle the car rolls
// over); counter-steering still catches it.
// The values live in chaos/slip.js (Police Chase uses them too); stop() puts the previous ones back.

import { acquireSlip, releaseSlip } from "../slip.js";

export default {
  id: "slippery_road",
  name: "Slippery Road",
  duration: 35,
  stack: "extend",           // triggered again while it runs: the time is added

  start(ctx) {
    acquireSlip(ctx.game, "slippery_road");
  },

  stop(ctx) {
    releaseSlip(ctx.game, "slippery_road");
  },
};
