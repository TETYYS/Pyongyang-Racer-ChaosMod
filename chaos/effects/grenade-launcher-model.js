// The gunner of the Grenade launcher effect (grenade-launcher.js): the Monument's stick man (stick-man.js: black bars, the Trollface for a
// head) with only his top half above the roof of the player's car - he peeks out of the roof, holding a rough white grenade launcher
// (a fat barrel, a revolving drum, stock and two grips; everything below is built from prisms) that he points over the side of the car.
//
// Same method as the other stick men: the game only takes whole meshes, so the body is a few pre-built poses (one mesh each, hidden but the
// current one) - here one per launcher pitch, with the arms solved onto the launcher's two grips - and the page moves and turns the current
// one every frame. The head (textured) and the launcher are separate meshes: the head turns with the aim, the launcher is tilted to the exact
// pitch (the hands are those of the nearest pose, a few degrees off at the most). There are no legs: his hips (the origin of the body mesh) are
// at the roof, and the part of him that would be inside the car is simply not built.
//
// Model space as in stick-man.js: x sideways, y up (0 = the hips), the figure faces -z; rotationY = atan2(-hx, -hz), rotationX > 0 = nose up.

import { skeleton, meshOf, sub, cross, norm, BODY as D, INK, loadHead, HEAD_WIDTH } from "./stick-man.js";
import { ik, rot, icosphere } from "./assault-model.js";

export { loadHead, HEAD_WIDTH };

const PHYS = "chaosmod.CarPhysics";
const rad2deg = 180 / Math.PI;

/** The man is drawn this many times the Monument's size (the car is ~300 long): he has to be seen from the chase camera. */
export const SCALE = 1.3;
const TUBE_X = 9;                                  // the launcher is on his right shoulder (his axis is x = 0)
const PIVOT_F = 30;                                // the launcher's pivot is this far in front of his shoulders
/** The launcher's pitches the poses are made for (radians): the aim is between the lowest and the highest. */
export const PITCHES = [-15, 0, 15, 30, 45, 60, 75].map((d) => d * Math.PI / 180);
const GRIPS = [[-15, -10.5], [-14, 18]];           // [up, forward] from the pivot: the rear (pistol) grip, the front grip
export const MUZZLE_F = 57.5;                      // from the pivot to the muzzle, along the barrel
const RECOIL_F = 10;                               // how far (model units) the launcher kicks back, at the most
const HEAD_LOOK = 0.45;                            // the head follows the launcher's pitch this much
const EYE_UP = 4;                                  // his eyes are this far above the middle of the head
const LAUNCHER_PAL = [0xf4f4f4, 0xd2d2d2, 0x8f8f8f];
export const GRENADE_PAL = [0x3b3f36];
export const GRENADE = icosphere(1);

// -- the launcher ------------------------------------------------------------------------------------------------------------------
/** A prism of `sides` flat sides (circumradius r) from a to b ([x, y, f]; z = -f), colour `col` (palette index), closed at both ends. */
function tube(m, a, b, r, sides, col) {
  const A = [a[0], a[1], -a[2]], B = [b[0], b[1], -b[2]];
  const d = norm(sub(B, A));
  const u = norm(cross(d, Math.abs(d[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const w = cross(d, u);
  const base = m.verts.length / 3;
  for (const e of [A, B]) {
    for (let i = 0; i < sides; i++) {
      const t = (i / sides) * 2 * Math.PI + (sides === 4 ? Math.PI / 4 : 0), c = Math.cos(t) * r, s = Math.sin(t) * r;
      m.verts.push(e[0] + u[0] * c + w[0] * s, e[1] + u[1] * c + w[1] * s, e[2] + u[2] * c + w[2] * s);
    }
  }
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    m.tris.push(base + i, base + j, base + sides + j, col, base + i, base + sides + j, base + sides + i, col);
  }
  for (const [k, e] of [[0, A], [1, B]]) {
    const c = m.verts.length / 3;
    m.verts.push(e[0], e[1], e[2]);
    for (let i = 0; i < sides; i++) m.tris.push(c, base + k * sides + i, base + k * sides + (i + 1) % sides, col);
  }
}

/** The launcher: origin at its pivot, the barrel along -z (forward), TUBE_X to the right of the man's axis. Mostly white. */
function launcherMesh() {
  const m = { verts: [], tris: [] };
  tube(m, [0, 0, -2], [0, 0, 56], 4.6, 8, 0);          // barrel
  tube(m, [0, 0, 53], [0, 0, 57.5], 6.2, 8, 1);        // muzzle ring
  tube(m, [0, -1, -17], [0, -1, 5], 7, 4, 0);          // receiver
  tube(m, [0, -1, 0], [0, -1, 16], 9.2, 8, 1);         // the revolving drum
  tube(m, [0, -3, -17], [0, -6, -31], 3.6, 4, 0);      // stock
  tube(m, [0, -6, -31], [0, -6, -33.5], 6, 4, 2);      // butt plate
  tube(m, [0, -3, -8], [0, -15, -10.5], 2.6, 4, 0);    // pistol grip (the right hand)
  tube(m, [0, -4, 18], [0, -14, 18], 2.4, 4, 0);       // front grip (the left hand)
  tube(m, [0, 4, 51], [0, 7, 51.5], 1.6, 4, 2);        // front sight
  tube(m, [0, 5, -7], [0, 8, -7.5], 1.6, 4, 2);        // rear sight
  for (let i = 0; i < m.verts.length; i += 3) m.verts[i] += TUBE_X;
  return m;
}

// -- the body ---------------------------------------------------------------------------------------------------------------------
/** One pose per launcher pitch: bars of the torso and the arms (no legs), hips at y = 0, the head's place and the launcher's pivot. */
function poseSet(headAspect) {
  return PITCHES.map((pitch) => {
    const s = skeleton({
      headH: HEAD_WIDTH * headAspect,
      arms: (sh) => {
        const pivot = [sh[1] - 2, sh[2] + PIVOT_F];                // [y, f] of the launcher's pivot
        const hands = GRIPS.map(([u, f]) => { const [hu, hf] = rot(u, f, pitch); return [TUBE_X, pivot[0] + hu, pivot[1] + hf]; });
        const right = ik([D.shX, sh[1], sh[2]], hands[0], D.upper, D.fore, [0.6, -1, -0.2]);
        const left = ik([-D.shX, sh[1], sh[2]], hands[1], D.upper, D.fore, [-0.3, -1, -0.3]);
        // (every bar gets its own copies of the joints: skeleton() shifts all bars up to put the feet on the ground)
        const bar = ([a, b, c]) => [[a.slice(), b.slice(), D.thick], [b.slice(), c.slice(), D.thick]];
        return { bars: [...bar(right), ...bar(left)], pivot };
      },
    });
    const bars = s.bars.slice(6);                                  // the first six are the legs
    const hipY = bars[0][0][1];                                    // (the torso is the first bar left; its start is the hips)
    for (const b of bars) { b[0][1] -= hipY; b[1][1] -= hipY; }
    return {
      ...meshOf(bars), pitch,
      head: { y: s.head.y - hipY, f: s.head.f },
      launcher: { y: s.custom.pivot[0] + s.lift - hipY, f: s.custom.pivot[1] },
    };
  });
}

export class GrenadeMan {
  /** `ctx` is the effect's context, `head` from loadHead(HEAD_WIDTH). */
  constructor(ctx, head) {
    const { game } = ctx;
    this.ctx = ctx;
    this.poses = poseSet(head.aspect);
    this.props = [];
    this.shown = null;                      // the pose mesh now visible
    this.visible = false;
    this.headHidden = false;
    this.cache = new Map();                 // the last value written to each property: nothing is written twice
    this.vel = new Map();
    this.pivot = { x: 0, y: 0, z: 0 };
    this.muzzle = { x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: -1 };
    const make = (verts, tris, pal) => { const n = game.spawnProp(verts, tris, pal); if (n >= 0) { this.props.push(n); this.#set(n, "visible", false); } return n; };
    for (const p of this.poses) p.n = make(p.verts, p.tris, INK);
    const lm = launcherMesh();
    this.launcherProp = make(lm.verts, lm.tris, LAUNCHER_PAL);
    this.headProp = game.spawnTexProp(head.verts, head.uvs, head.tris, head.pix, head.w, head.h);
    if (this.headProp >= 0) { this.props.push(this.headProp); this.#set(this.headProp, "visible", false); }
    for (const n of this.props) this.#set(n, "scale", SCALE);
    this.ok = this.headProp >= 0 && this.launcherProp >= 0 && this.poses.every((p) => p.n >= 0);
  }

  #set(n, prop, v) {
    const k = n * 16 + PROPS.indexOf(prop), c = this.cache.get(k);
    if (c === v || (typeof v === "number" && typeof c === "number" && Math.abs(c - v) < 1e-3)) return;
    this.cache.set(k, v);
    this.ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v);
  }

  /** The pose whose launcher pitch is nearest to `pitch`. */
  poseFor(pitch) {
    let best = 0;
    for (let i = 1; i < PITCHES.length; i++) if (Math.abs(PITCHES[i] - pitch) < Math.abs(PITCHES[best] - pitch)) best = i;
    return this.poses[best];
  }

  /**
   * Puts the man with his hips at (x, y, z), facing `yaw` (radians, as atan2(-hx, -hz)), the launcher pitched up by `pitch`; `kick` (0..1)
   * pushes the launcher back (the recoil). Sets this.muzzle: where the barrel ends and the way it points.
   */
  place(x, y, z, yaw, pitch, kick = 0) {
    const pose = this.poseFor(pitch);
    const S = SCALE, sin = Math.sin(yaw), cos = Math.cos(yaw);
    const at = (n, f, up, rx = 0) => {
      this.#set(n, "x", x - sin * f * S); this.#set(n, "z", z - cos * f * S); this.#set(n, "y", y + up * S);
      this.#set(n, "rotationY", yaw * rad2deg); this.#set(n, "rotationX", rx * rad2deg);
    };
    if (this.shown !== pose) {
      this.#set(pose.n, "visible", true);
      if (this.shown) { this.#set(this.shown.n, "visible", false); this.#vel(this.shown.n, 0, 0); }
      else { this.#set(this.headProp, "visible", true); this.#set(this.launcherProp, "visible", true); }
      this.shown = pose;
    }
    this.visible = true;
    this.#set(this.headProp, "visible", !this.headHidden);       // (hidden while the camera is in it: the first-person view)
    at(pose.n, 0, 0);
    at(this.headProp, pose.head.f, pose.head.y, pitch * HEAD_LOOK);
    const lf = pose.launcher.f - kick * RECOIL_F;
    at(this.launcherProp, lf, pose.launcher.y, pitch);
    // the muzzle: the launcher's pivot, TUBE_X to the right, MUZZLE_F along the barrel
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const dx = -sin * cp, dy = sp, dz = -cos * cp;
    const px = x - sin * lf * S + cos * TUBE_X * S, py = y + pose.launcher.y * S, pz = z - cos * lf * S - sin * TUBE_X * S;
    this.pivot = { x: px, y: py, z: pz };
    this.muzzle = { x: px + dx * MUZZLE_F * S, y: py + dy * MUZZLE_F * S, z: pz + dz * MUZZLE_F * S, dx, dy, dz };
    return this.muzzle;
  }

  /** Where his eyes are from his hips, in the world, for a launcher aimed at (yaw, pitch): { x, y, z }. */
  eye(yaw, pitch) {
    const pose = this.poseFor(pitch), S = SCALE;
    return { x: -Math.sin(yaw) * pose.head.f * S, y: pose.head.y * S + EYE_UP * S, z: -Math.cos(yaw) * pose.head.f * S };
  }

  #vel(n, vx, vz) {
    const q = this.vel.get(n);
    if (q && Math.abs(q[0] - vx) < 1 && Math.abs(q[1] - vz) < 1) return;
    this.vel.set(n, [vx, vz]);
    this.ctx.game.setMeshVelocity(1, n, vx, vz);
  }

  /** Every frame, after place(): the velocity (units/s) the game moves him with between its ticks - the car's. */
  drive(vx, vz) {
    if (!this.shown) return;
    for (const n of [this.shown.n, this.headProp, this.launcherProp]) this.#vel(n, vx, vz);
  }

  hide() {
    if (this.shown) { this.#set(this.shown.n, "visible", false); this.#vel(this.shown.n, 0, 0); this.shown = null; }
    this.#set(this.headProp, "visible", false); this.#vel(this.headProp, 0, 0);
    this.#set(this.launcherProp, "visible", false); this.#vel(this.launcherProp, 0, 0);
    this.visible = false;
  }

  /** The meshes are the effect's props: it drops them. */
  get propNumbers() { return this.props; }
}

const PROPS = ["x", "y", "z", "rotationX", "rotationY", "scale", "visible"];
