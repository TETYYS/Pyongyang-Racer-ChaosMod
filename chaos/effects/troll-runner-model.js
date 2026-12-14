// The runners of the Military Checkpoint (military-checkpoint.js): the Griefer trollface man (assault-model.js: the Monument's stick man, white, the
// gunman-head.png face) without his RPG, running. Same method as the other stick men: one pre-built mesh per pose (hidden but the current one) and
// the head a separate textured mesh put where the current pose's head is. The poses are a run cycle (the walk cycle of stick-man.js with a wider
// swing) and one standing pose.
//
// Unlike the gunman he MOVES: the game moves the current pose's mesh and the head itself, once per game tick like the player and the camera
// (CarPhysics.setVel / stepKin, see police-van-prop.js): a prop nudged every browser frame glides while the camera steps at 12 Hz. So drive()
// only gives the heading and the velocity, pos() reads where the game has put him, and show() writes the position (on a change of pose).
//
// Model space as in stick-man.js: x sideways, y up (0 = soles of the feet), the figure faces -z; rotationY = atan2(-hx, -hz).

import { skeleton, meshOf, BODY as D, HEAD_WIDTH } from "./stick-man.js";

export { loadGunmanHead } from "./assault-model.js";

const PHYS = "chaosmod.CarPhysics";
const rad2deg = 180 / Math.PI;

/** The runners are drawn this many times the size of the Monument's man (the Griefer gunman is 3). */
export const SCALE = 2 / 3;
const RUN_POSES = 8;                           // frames of the run cycle (one cycle = two steps)
const RUN_WALK = 1.25;                         // swing of the legs and arms (1 = the Monument's walk)
const BODY_PAL = [0xf4f4f4];                   // white, as the gunman
/** Distance one run cycle covers, in game units (a little short = no skating). */
export const STRIDE = 2 * 2 * (D.thigh + D.shin) * Math.sin(0.62 * RUN_WALK) * 0.8 * SCALE;
export const POSE = { RUN: 0, RUN_N: RUN_POSES, STAND: RUN_POSES };

export class TrollRunner {
  /** `ctx` is the effect's context, `head` from loadGunmanHead(), `ground(x, z)` the terrain height. */
  constructor(ctx, head, ground) {
    const { game } = ctx;
    this.ctx = ctx;
    this.ground = ground;
    const mk = (params) => { const s = skeleton({ ...params, headH: HEAD_WIDTH * head.aspect }); return { ...meshOf(s.bars), head: s.head }; };
    this.poses = Array.from({ length: RUN_POSES }, (_, i) => mk({ phase: (i / RUN_POSES) * 2 * Math.PI, walk: RUN_WALK }));
    this.poses.push(mk({ walk: 0 }));
    this.props = [];
    this.shown = null;                          // the pose mesh now visible
    for (const p of this.poses) {
      p.n = game.spawnProp(p.verts, p.tris, BODY_PAL);
      if (p.n >= 0) { this.props.push(p.n); this.#set(p.n, "visible", false); }
    }
    this.headProp = game.spawnTexProp(head.verts, head.uvs, head.tris, head.pix, head.w, head.h);
    if (this.headProp >= 0) { this.props.push(this.headProp); this.#set(this.headProp, "visible", false); }
    for (const n of this.props) this.#set(n, "scale", SCALE);
    this.ok = this.headProp >= 0 && this.poses.every((p) => p.n >= 0);
  }

  #set(n, prop, v) { this.ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v); }

  get visible() { return this.shown !== null; }

  /** Where the game has moved him to (null while he is hidden). */
  pos() {
    if (!this.shown) return null;
    const { bridge } = this.ctx, n = this.shown.n;
    return { x: bridge.num(`${PHYS}::props.${n}.x`, 0), z: bridge.num(`${PHYS}::props.${n}.z`, 0) };
  }

  /** Puts him at (x, z) in pose `i`, facing `yaw` (radians, as atan2(-hx, -hz)); the old pose is hidden and stopped. */
  show(i, x, z, yaw) {
    const { game } = this.ctx;
    const pose = this.poses[i];
    const y = this.ground(x, z);
    this.#set(pose.n, "x", x); this.#set(pose.n, "z", z); this.#set(pose.n, "y", y);
    this.#set(pose.n, "rotationY", yaw * rad2deg);
    const h = pose.head, sin = Math.sin(yaw), cos = Math.cos(yaw);
    this.#set(this.headProp, "x", x - sin * h.f * SCALE); this.#set(this.headProp, "z", z - cos * h.f * SCALE);
    this.#set(this.headProp, "y", y + h.y * SCALE);
    this.#set(this.headProp, "rotationY", yaw * rad2deg); this.#set(this.headProp, "rotationX", -h.pitch * rad2deg);
    if (this.shown !== pose) {
      this.#set(pose.n, "visible", true);
      if (this.shown) { this.#set(this.shown.n, "visible", false); game.setMeshVelocity(1, this.shown.n, 0, 0); }
      else this.#set(this.headProp, "visible", true);
      this.shown = pose;
    }
  }

  /** Every frame: the heading and the velocity (units/s) he moves with, and the height of the ground under him. */
  drive(x, z, yaw, vx, vz) {
    const { game } = this.ctx;
    if (!this.shown) return;
    const n = this.shown.n, y = this.ground(x, z);
    this.#set(n, "rotationY", yaw * rad2deg); this.#set(this.headProp, "rotationY", yaw * rad2deg);
    this.#set(n, "y", y); this.#set(this.headProp, "y", y + this.shown.head.y * SCALE);
    game.setMeshVelocity(1, n, vx, vz);
    game.setMeshVelocity(1, this.headProp, vx, vz);
  }

  hide() {
    const { game } = this.ctx;
    if (!this.shown) return;
    this.#set(this.shown.n, "visible", false);
    this.#set(this.headProp, "visible", false);
    game.setMeshVelocity(1, this.shown.n, 0, 0);
    game.setMeshVelocity(1, this.headProp, 0, 0);
    this.shown = null;
  }

  /** The meshes are the effect's props: it drops them. */
  get propNumbers() { return this.props; }
}
