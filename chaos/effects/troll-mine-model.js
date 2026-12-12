// The man and the mine of the Trollface, Mine effect (troll-mine.js).
//
// The man is the spike-strip man (spike-strip-model.js: the Griefer trollface stick man, white, drawn SCALE times life size) with a TM-46
// anti-tank mine in both hands instead of the folded strip. The mine (chaos/assets/mine.json, made from the FBX by tools/mine/bake.py: 320
// flat-coloured triangles) is baked into the poses where he holds it, at 1/SCALE of its landed size (the man's meshes are drawn SCALE times
// bigger), and is a prop of its own once thrown.
//
// Model space as in stick-man.js: x sideways, y up (0 = soles of the feet), the figure faces -z; the mine's handle points back at his body.

import { StripMan, SCALE } from "./spike-strip-model.js";

export { SCALE };
export { loadGunmanHead } from "./assault-model.js";

// Hands are given as [x, y below the shoulder, f in front of it] (see spike-strip-model.js). The mine is a disc about 63 wide in the man's
// own units, so he holds it by the rim: hands 30 either side of the middle. The throw is a sidearm fling like a frisbee; the mine leaves his
// hands at THROW_RELEASE of it.
const HOLD = { bow: 0.05, hands: [[30, 20, 24], [-30, 20, 24]], pack: true };
const THROW = [
  { bow: -0.14, hands: [[34, 8, 10], [-20, 6, 14]], pack: true },        // wind up: the mine pulled back to his right
  { bow: 0.12, hands: [[32, 14, 26], [-20, 12, 28]], pack: true },
  { bow: 0.32, hands: [[30, 26, 40], [-22, 24, 40]], pack: true },
  { bow: 0.42, hands: [[24, 36, 44], [-24, 34, 44]], pack: false },      // released
];
const AFTER = { bow: 0.04, hands: [[9, 52, 5], [-9, 52, 5]], pack: false };   // arms down, watching what happens
export const POSES = [HOLD, ...THROW, AFTER];
export const POSE = { HOLD: 0, THROW: 1, THROW_N: THROW.length, AFTER: 1 + THROW.length };
export const THROW_RELEASE = 3 / THROW.length;

export async function loadMine(base = new URL("../assets/", import.meta.url)) {
  const r = await fetch(new URL("mine.json", base));
  if (!r.ok) throw new Error("mine.json: " + r.status);
  return r.json();
}

/** The man (white body, colour 0) with the mine's colours after it in the palette. `mine` from loadMine(). */
export function mineMan(ctx, head, mine, ground) {
  const pal = [0xf4f4f4, ...mine.pal];
  const addPack = (m, c) => {
    const b = m.verts.length / 3;
    for (let i = 0; i < mine.verts.length; i += 3) {
      // (centred on his hands, lying flat; its underside middle is the mesh's origin, so lower it by half its height)
      m.verts.push(c[0] + mine.verts[i] / SCALE, c[1] + (mine.verts[i + 1] - mine.height / 2) / SCALE, c[2] + mine.verts[i + 2] / SCALE);
    }
    for (let i = 0; i < mine.tris.length; i += 4) m.tris.push(b + mine.tris[i], b + mine.tris[i + 1], b + mine.tris[i + 2], 1 + mine.tris[i + 3]);
  };
  return new StripMan(ctx, head, ground, { poses: POSES, addPack, pal });
}
