// The man and the strip of the Spike Strip effect (spike-strip.js).
//
// The man is the Griefer trollface gunman (assault-model.js: the Monument's stick man, white, the gunman-head.png face, drawn SCALE times life
// size) without his RPG: he holds a folded spike strip (a small black-and-yellow pack) in both hands, throws it across the road and then
// holds its cord. Same method as the gunman: one pre-built mesh per pose (hidden but the current one), the head a separate textured mesh
// placed where the current pose's head is. The arms are solved with two-bone IK to where the hands should be in each pose.
//
// The strip is SEGMENTS short bars (alternately black and yellow, a row of steel spikes on top), one mesh each, laid end to end across the
// road. Deployed like a real accordion strip: all segments start bunched at the thrower and spread out to their places together.
//
// Model space as in stick-man.js: x sideways, y up (0 = soles of the feet), the figure faces -z; rotationY = atan2(-hx, -hz).

import { skeleton, meshOf, sub, norm, BODY as D, HEAD_WIDTH } from "./stick-man.js";
import { SCALE } from "./assault-model.js";

export { SCALE };
export { loadGunmanHead } from "./assault-model.js";

const PHYS = "chaosmod.CarPhysics";
const rad2deg = 180 / Math.PI;

const BODY_PAL = [0xf4f4f4, 0x161616, 0xf2c21a];   // white body, black and yellow pack
export const STRIP_PAL = [0x1b1b1b, 0xf2c21a, 0xc9ccd1, 0x6d7075];   // black, yellow, spike steel (lit), spike steel (dark)

// -- poses -------------------------------------------------------------------------------------------------------------------
// Hands are given as [x, y below the shoulder, f in front of it]. The throw goes from the pack at the chest to the arms flung forward and
// down (the pack leaves his hands at THROW_RELEASE); CORD = holding the cord low in front of him; PULL = leaning back, pulling it in.
const HOLD = { bow: 0, hands: [[7, 16, 20], [-7, 16, 20]], pack: true };
const THROW = [
  { bow: -0.12, hands: [[9, 2, 8], [-5, 0, 6]], pack: true },        // wind up: pack pulled back to the right shoulder
  { bow: 0.12, hands: [[7, 14, 26], [-7, 14, 26]], pack: true },
  { bow: 0.32, hands: [[6, 30, 40], [-6, 30, 40]], pack: true },
  { bow: 0.42, hands: [[6, 40, 44], [-6, 38, 44]], pack: false },    // released
];
const CORD = { bow: 0.12, hands: [[7, 44, 18], [-6, 36, 14]], pack: false };
const PULL = { bow: -0.15, hands: [[7, 30, 6], [-6, 24, 2]], pack: false };
export const POSES = [HOLD, ...THROW, CORD, PULL];
export const POSE = { HOLD: 0, THROW: 1, THROW_N: THROW.length, CORD: 1 + THROW.length, PULL: 2 + THROW.length };
export const THROW_RELEASE = 3 / THROW.length;     // share of the throw at which the pack leaves his hands

/** Shoulder `S`, hand `T`: [S, elbow, hand]; the elbow bends towards `pole` (as in assault-model.js). */
function ik(S, T, a, b, pole) {
  let d = sub(T, S), L = Math.hypot(d[0], d[1], d[2]);
  const reach = a + b - 0.5;
  if (L > reach) { d = d.map((v) => v * reach / L); L = reach; T = [S[0] + d[0], S[1] + d[1], S[2] + d[2]]; }
  const dir = d.map((v) => v / (L || 1));
  const x = (a * a - b * b + L * L) / (2 * (L || 1));
  const h = Math.sqrt(Math.max(0, a * a - x * x));
  const dp = pole[0] * dir[0] + pole[1] * dir[1] + pole[2] * dir[2];
  const p = norm([pole[0] - dir[0] * dp, pole[1] - dir[1] * dp, pole[2] - dir[2] * dp]);
  return [S, [S[0] + dir[0] * x + p[0] * h, S[1] + dir[1] * x + p[1] * h, S[2] + dir[2] * x + p[2] * h], T];
}

/** An axis-aligned box (model space, z = -f) as triangles of colour `col`, appended to `verts` / `tris`. */
function box(verts, tris, [cx, cy, cz], [hx, hy, hz], col) {
  const b = verts.length / 3;
  for (const sy of [-1, 1]) for (const sz of [-1, 1]) for (const sx of [-1, 1]) verts.push(cx + sx * hx, cy + sy * hy, cz + sz * hz);
  // corners: index = (sy>0)*4 + (sz>0)*2 + (sx>0)
  const quad = (a, c, d, e) => tris.push(b + a, b + c, b + d, col, b + a, b + d, b + e, col);
  quad(0, 1, 3, 2); quad(4, 5, 7, 6);   // bottom, top
  quad(0, 1, 5, 4); quad(2, 3, 7, 6);   // the two z faces
  quad(0, 2, 6, 4); quad(1, 3, 7, 5);   // the two x faces
}

/** The folded strip between his hands: a black block with a yellow band. `c` = the middle of his hands (model space, y includes the lift). */
function foldedStrip(m, c) {
  box(m.verts, m.tris, c, [11, 7, 6], 1);
  box(m.verts, m.tris, [c[0], c[1], c[2]], [4, 7.6, 6.6], 2);
}

/**
 * The pose's mesh. `addPack(m, c)` draws what he holds (only in poses with `pack: true`) around `c`, the middle of his hands; Trollface, Mine
 * (troll-mine.js) gives him a landmine instead of the strip.
 */
export function poseMesh(pose, headAspect, addPack = foldedStrip) {
  const s = skeleton({
    bow: pose.bow,
    headH: HEAD_WIDTH * headAspect,
    arms: (sh) => {
      const hands = pose.hands.map(([x, dy, f]) => [x, sh[1] - dy, sh[2] + f]);
      const right = ik([D.shX, sh[1], sh[2]], hands[0], D.upper, D.fore, [0.5, -1, -0.3]);
      const left = ik([-D.shX, sh[1], sh[2]], hands[1], D.upper, D.fore, [-0.5, -1, -0.3]);
      // (every bar gets its own copies of the joints: skeleton() shifts all bars up to put the feet on the ground)
      const bar = ([a, b, c]) => [[a.slice(), b.slice(), D.thick], [b.slice(), c.slice(), D.thick]];
      return { bars: [...bar(right), ...bar(left)], hands };
    },
  });
  const m = meshOf(s.bars);
  if (pose.pack) {
    const [r, l] = s.custom.hands;
    addPack(m, [(r[0] + l[0]) / 2, (r[1] + l[1]) / 2 + s.lift, -((r[2] + l[2]) / 2 + 5)]);
  }
  return { ...m, head: s.head };
}

// -- the strip ---------------------------------------------------------------------------------------------------------------
/**
 * One segment of the strip, centred on its origin: `len` along x (across the road), `depth` along z, a low bar with two rows of spikes on
 * top. `col` = the bar's colour (0 black, 1 yellow). Returns { verts, tris } for STRIP_PAL.
 */
export function stripSegment(len, depth, height, spike, col) {
  const verts = [], tris = [];
  box(verts, tris, [0, height / 2, 0], [len / 2, height / 2, depth / 2], col);
  const per = Math.max(2, Math.round(len / 28));
  for (const row of [-0.25, 0.25]) {
    for (let i = 0; i < per; i++) {
      const x = -len / 2 + (i + 0.5 + (row > 0 ? 0.25 : -0.25)) * len / per;
      const z = row * depth, r = spike * 0.28;
      const b = verts.length / 3;
      verts.push(x - r, height, z - r, x + r, height, z - r, x, height, z + r, x, height + spike, z);   // a three-sided spike
      tris.push(b, b + 1, b + 3, 2, b + 1, b + 2, b + 3, 3, b + 2, b, b + 3, 2);
    }
  }
  return { verts, tris };
}

// -- the man -----------------------------------------------------------------------------------------------------------------
export class StripMan {
  /**
   * `ctx` is the effect's context, `head` from loadGunmanHead(), `ground(x, z)` the terrain height. `opts` = { poses, addPack, pal } for a
   * man with other poses / something else in his hands (see poseMesh; `pal` = the colours: 0 = his body, the rest the pack's).
   */
  constructor(ctx, head, ground, opts = {}) {
    const { game } = ctx;
    this.ctx = ctx;
    this.ground = ground;
    this.poses = (opts.poses || POSES).map((p) => poseMesh(p, head.aspect, opts.addPack));
    this.props = [];
    this.shown = null;
    const make = (verts, tris, pal) => { const n = game.spawnProp(verts, tris, pal); if (n >= 0) { this.props.push(n); this.#set(n, "visible", false); } return n; };
    for (const p of this.poses) p.n = make(p.verts, p.tris, opts.pal || BODY_PAL);
    this.headProp = game.spawnTexProp(head.verts, head.uvs, head.tris, head.pix, head.w, head.h);
    if (this.headProp >= 0) { this.props.push(this.headProp); this.#set(this.headProp, "visible", false); }
    for (const n of this.props) this.#set(n, "scale", SCALE);
    this.ok = this.headProp >= 0 && this.poses.every((p) => p.n >= 0);
  }

  #set(n, prop, v) { this.ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v); }

  /** Puts the man at (x, z) in pose `i`, facing `yaw` (radians, as atan2(-hx, -hz)). */
  place(i, x, z, yaw) {
    const pose = this.poses[i];
    const y = this.ground(x, z);
    this.#set(pose.n, "x", x); this.#set(pose.n, "z", z); this.#set(pose.n, "y", y);
    this.#set(pose.n, "rotationY", yaw * rad2deg);
    if (this.shown !== pose) {
      this.#set(pose.n, "visible", true);
      if (this.shown) this.#set(this.shown.n, "visible", false);
      else this.#set(this.headProp, "visible", true);
      this.shown = pose;
    }
    const h = pose.head, sin = Math.sin(yaw), cos = Math.cos(yaw);
    this.#set(this.headProp, "x", x - sin * h.f * SCALE); this.#set(this.headProp, "z", z - cos * h.f * SCALE);
    this.#set(this.headProp, "y", y + h.y * SCALE);
    this.#set(this.headProp, "rotationY", yaw * rad2deg); this.#set(this.headProp, "rotationX", -h.pitch * rad2deg);
  }

  hide() {
    if (this.shown) { this.#set(this.shown.n, "visible", false); this.shown = null; }
    this.#set(this.headProp, "visible", false);
  }

  get propNumbers() { return this.props; }
}
