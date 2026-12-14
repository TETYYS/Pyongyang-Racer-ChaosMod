// The gunman of the Griefer trollface effect (assault.js): the stick man of the Kim Monument (stick-man.js: white bars here, a flat picture of a face for a
// head that turns with the body) with a different face (chaos/assets/gunman-head.png), carrying an RPG-7 (chaos/assets/rpg.json, made from the
// FBX by tools/rpg/bake.py: 320 triangles for the launcher, 160 for the rocket, flat colours).
//
// Same method as the walker: the game only takes whole meshes, so the body is a few pre-built poses (one mesh each, hidden but the current one)
// and the page moves and turns the current one every frame. The poses go from "launcher on the shoulder, muzzle up" to "launcher levelled at
// you" to a recoil pose. Each pose also says where the launcher (an empty tube + the rocket, two more meshes) and the head go. The arms are
// solved to hold the launcher's two grips, so launcher and hands always match.
//
// Model space as in stick-man.js: x sideways, y up (0 = soles of the feet), the figure faces -z; rotationY = atan2(-hx, -hz), rotationX > 0 =
// nose up (checked for the head in the game).

import { skeleton, meshOf, sub, norm, BODY as D, loadHead, HEAD_WIDTH } from "./stick-man.js";

const PHYS = "chaosmod.CarPhysics";
const rad2deg = 180 / Math.PI;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** The whole man (and his launcher) is drawn this many times bigger than the Monument's: he has to be seen from far away. */
export const SCALE = 3;
export const TUBE_X = 10;                       // the launcher rests on his right shoulder (his axis is x = 0)
export const CARRY_PITCH = 62 * Math.PI / 180;  // muzzle up, launcher on the shoulder
/** Poses: aim 0 = carrying, 1 = levelled at the target; `recoil` leans him back for the shot. */
export const POSES = [0, 1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6, 1].map((aim) => ({ aim })).concat({ aim: 1, recoil: true });
export const POSE = { CARRY: 0, AIMED: 6, FIRED: 7 };
const HEAD_FILE = new URL("../assets/gunman-head.png", import.meta.url);
const WHITE = [0xf4f4f4];                     // the body is white (the Monument's is black): he has to be seen from far away
const FLAME_PAL = [0xffd23c, 0xff7a1a];

export const loadGunmanHead = () => loadHead(HEAD_WIDTH, HEAD_FILE);

export async function loadRpg(base = new URL("../assets/", import.meta.url)) {
  const r = await fetch(new URL("rpg.json", base));
  if (!r.ok) throw new Error("rpg.json: " + r.status);
  return r.json();
}

// -- the arms: two-bone IK ---------------------------------------------------------------------------------------------------
/** Shoulder `S`, hand `T`: [S, elbow, hand]; the elbow bends towards `pole`. A hand out of reach is pulled to the arm's length. */
export function ik(S, T, a, b, pole) {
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

/** Where a point of the launcher's frame ((up, forward) from the shoulder rest) is when the launcher is pitched up by `pitch`. */
export const rot = (u, f, pitch) => [f * Math.sin(pitch) + u * Math.cos(pitch), f * Math.cos(pitch) - u * Math.sin(pitch)];   // [up, forward]

function poseSet(rpg, headAspect) {
  const grips = rpg.grips.map(([u, z]) => [u, -z]);       // [up, forward] of the rear and the front grip, from the shoulder rest
  return POSES.map((p) => {
    const pitch = CARRY_PITCH * (1 - p.aim) + (p.recoil ? 0.05 : 0);
    const s = skeleton({
      bow: p.recoil ? -0.1 : 0,
      headH: HEAD_WIDTH * headAspect,
      arms: (sh) => {
        const pivot = [sh[1] - 3, sh[2] + 2];             // [y, f] of the shoulder rest (the tube axis runs a little below the shoulder)
        const hands = grips.map(([u, f]) => { const [hu, hf] = rot(u, f, pitch); return [TUBE_X, pivot[0] + hu, pivot[1] + hf]; });
        const right = ik([D.shX, sh[1], sh[2]], hands[0], D.upper, D.fore, [0.6, -1, -0.2]);      // right hand on the rear grip
        const left = ik([-D.shX, sh[1], sh[2]], hands[1], D.upper, D.fore, [-0.3, -1, -0.3]);     // left hand on the front grip
        // (every bar gets its own copies of the joints: skeleton() shifts all bars up to put the feet on the ground)
        const bar = ([a, b, c]) => [[a.slice(), b.slice(), D.thick], [b.slice(), c.slice(), D.thick]];
        return { bars: [...bar(right), ...bar(left)], pivot };
      },
    });
    return { ...meshOf(s.bars), head: s.head, launcher: { y: s.custom.pivot[0] + s.lift, f: s.custom.pivot[1], pitch } };
  });
}

// -- small shapes for the smoke and fire ----------------------------------------------------------------------------------------
/** Unit icosphere (subdivided `n` times): flat-coloured, colour 0. */
export function icosphere(n = 1) {
  const t = (1 + Math.sqrt(5)) / 2;
  let v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map(norm);
  let f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (let i = 0; i < n; i++) {
    const mid = new Map(), nf = [];
    const m = (a, b) => {
      const k = a < b ? a + "_" + b : b + "_" + a;
      if (!mid.has(k)) { mid.set(k, v.length); v.push(norm([(v[a][0] + v[b][0]) / 2, (v[a][1] + v[b][1]) / 2, (v[a][2] + v[b][2]) / 2])); }
      return mid.get(k);
    };
    for (const [a, b, c] of f) { const ab = m(a, b), bc = m(b, c), ca = m(c, a); nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]); }
    f = nf;
  }
  return { verts: v.flat(), tris: f.flatMap(([a, b, c]) => [a, b, c, 0]) };
}

/** The rocket's exhaust flame: base (radius `r`) at the origin, tip `len` behind it (+z), two layers (yellow core inside orange). */
export function flame(r = 7, len = 55) {
  const verts = [], tris = [];
  for (const [k, col] of [[1, 1], [0.55, 0]]) {
    const b = verts.length / 3, N = 6;
    for (let i = 0; i < N; i++) { const a = (i / N) * 2 * Math.PI; verts.push(Math.cos(a) * r * k, Math.sin(a) * r * k, 0); }
    verts.push(0, 0, len * k);
    for (let i = 0; i < N; i++) tris.push(b + i, b + (i + 1) % N, b + N, col);
  }
  return { verts, tris, pal: FLAME_PAL };
}

// -- the gunman ---------------------------------------------------------------------------------------------------------------
export class Gunman {
  /** `ctx` is the effect's context, `head` from loadGunmanHead(), `rpg` from loadRpg(), `ground(x, z)` the terrain height. */
  constructor(ctx, head, rpg, ground) {
    const { game } = ctx;
    this.ctx = ctx;
    this.ground = ground;
    this.poses = poseSet(rpg, head.aspect);
    this.props = [];
    this.shown = null;                      // the pose mesh now visible
    this.visible = false;
    this.rocketLoaded = true;
    this.muzzle = rpg.muzzle;               // from the shoulder rest to the tip of the loaded rocket
    const make = (verts, tris, pal) => { const n = game.spawnProp(verts, tris, pal); if (n >= 0) { this.props.push(n); this.#set(n, "visible", false); } return n; };
    for (const p of this.poses) p.n = make(p.verts, p.tris, WHITE);
    const lv = rpg.launcher.verts.slice();
    for (let i = 0; i < lv.length; i += 3) lv[i] += TUBE_X;
    const rv = rpg.rocket.verts.slice();
    for (let i = 0; i < rv.length; i += 3) rv[i] += TUBE_X;
    this.launcherProp = make(lv, rpg.launcher.tris, rpg.pal);
    this.rocketProp = make(rv, rpg.rocket.tris, rpg.pal);
    this.headProp = game.spawnTexProp(head.verts, head.uvs, head.tris, head.pix, head.w, head.h);
    if (this.headProp >= 0) { this.props.push(this.headProp); this.#set(this.headProp, "visible", false); }
    for (const n of this.props) this.#set(n, "scale", SCALE);
    this.ok = this.headProp >= 0 && this.launcherProp >= 0 && this.rocketProp >= 0 && this.poses.every((p) => p.n >= 0);
    this.pivot = { x: 0, y: 0, z: 0, pitch: 0 };   // world position of the shoulder rest and the launcher's pitch, after place()
  }

  #set(n, prop, v) { this.ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v); }

  /** Loads a rocket again (a new attack); (x, y, z) = roughly where the shoulder rest will be, for aiming before the first place(). */
  reload(x, y, z) { this.rocketLoaded = true; this.pivot = { x, y, z, pitch: 0 }; }

  /**
   * Puts the man at (x, z) in pose `i`, facing `yaw` (radians, as atan2(-hx, -hz)). `aimPitch` (radians, + = up) tilts the levelled
   * launcher at its target. Returns the pivot (the shoulder rest) in the world.
   */
  place(i, x, z, yaw, aimPitch = 0) {
    const pose = this.poses[i];
    const y = this.ground(x, z);
    this.#set(pose.n, "x", x); this.#set(pose.n, "z", z); this.#set(pose.n, "y", y);
    this.#set(pose.n, "rotationY", yaw * rad2deg);
    if (this.shown !== pose) {
      this.#set(pose.n, "visible", true);
      if (this.shown) this.#set(this.shown.n, "visible", false);
      else this.#showParts(true);
      this.shown = pose;
    }
    this.visible = true;
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    const at = (n, f, up, pitch) => {
      this.#set(n, "x", x - sin * f * SCALE); this.#set(n, "z", z - cos * f * SCALE); this.#set(n, "y", y + up * SCALE);
      this.#set(n, "rotationY", yaw * rad2deg); this.#set(n, "rotationX", pitch * rad2deg);
    };
    const h = pose.head, l = pose.launcher;
    at(this.headProp, h.f, h.y, -h.pitch);
    const pitch = l.pitch + (i >= POSE.AIMED ? aimPitch : 0);
    at(this.launcherProp, l.f, l.y, pitch);
    if (this.rocketLoaded) at(this.rocketProp, l.f, l.y, pitch);
    this.pivot = { x: x - sin * l.f * SCALE, y: y + l.y * SCALE, z: z - cos * l.f * SCALE, pitch };
    return this.pivot;
  }

  #showParts(on) {
    this.#set(this.headProp, "visible", on);
    this.#set(this.launcherProp, "visible", on);
    if (this.rocketLoaded) this.#set(this.rocketProp, "visible", on);
  }

  /** The rocket leaves the launcher: its mesh is the effect's from here on (it moves it itself). */
  releaseRocket() { this.rocketLoaded = false; return this.rocketProp; }

  hide() {
    if (this.shown) { this.#set(this.shown.n, "visible", false); this.shown = null; }
    this.#showParts(false);
    this.visible = false;
  }

  /** The meshes are the effect's props: it drops them. */
  get propNumbers() { return this.props; }
}
