// The stick man of the Monument effect (kim-monument.js): a black stick figure with the Trollface (chaos/assets/trollface.png, the
// English Wikipedia image) for a head that climbs out of the player's car, walks up to the monument, bows, walks back and gets in again.
//
// How it is drawn: the game only takes whole meshes (spawnProp / spawnTexProp), so the body is a set of pre-built poses - a walk cycle,
// a "rising from the seat" sequence and a bow - one flat-coloured mesh each (thin four-sided bars), all hidden except the current one.
// Every browser frame the current pose is moved and turned and the others stay hidden. The head is a separate textured mesh (a fan that
// follows the outline of the picture, with a black back and rim: a thin solid head) that turns with the body, so the face is only seen when
// he looks your way, and that nods forward with the torso in the bow; it is put where the current pose's head is. Everything is written by the page in the same frame, so the parts never drift apart. (The car and
// the camera are standing still while this goes on; a prop moved by the page against a moving camera would look jerky.)
//
// Model space as in kim-statue-model.js: x sideways, y up (0 = soles of the feet), the figure faces -z; rotationY = atan2(-hx, -hz).

const PHYS = "chaosmod.CarPhysics";
const rad2deg = 180 / Math.PI;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// -- size (game units; the player's car is ~300 long, 140 wide) and timing --------------------------------------------------
const D = { thigh: 38, shin: 38, torso: 50, upper: 28, fore: 28, foot: 15, hipX: 8, shX: 8, head: 58, thick: 7, torsoThick: 9 };
export const HEAD_WIDTH = D.head;
export { D as BODY, INK };
const WALK_POSES = 10;                            // frames of the walk cycle (one cycle = two steps)
const SIT_POSES = [1, 0.6, 0.25];                 // getting out: 1 = sitting, 0 = standing
const BOW_POSES = [0, 0.3, 0.65, 1.0, 1.3, 1.5];  // torso lean in radians (a bit over 85 degrees at the end)
const GAIT = { swing: 0.62, knee: 0.95, arm: 0.7, lean: 0.07 };
const STRIDE = 2 * 2 * (D.thigh + D.shin) * Math.sin(GAIT.swing) * 0.8;   // distance covered in one walk cycle (a little short = no skating)
const EXIT_S = 0.8;                               // climbing out / getting in
const BOW_DOWN_S = 0.8, BOW_HOLD_S = 1.7, BOW_UP_S = 0.8;
const WALK_TARGET_S = 3, WALK_MIN = 180, WALK_MAX = 420;   // units/s: the walk takes about WALK_TARGET_S, but never faster than WALK_MAX
const HEAD_FAN = 28;                              // sides of the head polygon
const HEAD_TEX = 128;                             // the picture is sent to the game pixel by pixel, so keep it small
const HEAD_DEPTH = 16;                            // the head is this thick (front disc with the face, back disc, rim)
const FACE_ROWS = 112;                            // rows of the head texture that hold the picture; the rest is solid black (back and rim)
const PITCH_SIGN = -1;                           // rotationX of the head for a forward lean (checked in the game: positive tilts the face up)
const FLIP_HEAD_V = false;                        // same as FLIP_V in kim-statue-model.js
const INK = [0x0c0c0c];                           // the body's palette

// -- the skeleton ------------------------------------------------------------------------------------------------------------
/**
 * A pose as bars and a head position. Parameters: phase (walk cycle angle), walk (0..1 how much of the walk swing), sit (0..1),
 * bow (torso lean, rad). Works in (x, y, f) with f = forward; the feet are put on y = 0.
 */
export function skeleton({ phase = 0, walk = 0, sit = 0, bow = 0, arms = null, headH = D.head * 0.81 }) {
  const bars = [];                                      // [[x, y, f], [x, y, f], thickness]
  const lean = GAIT.lean * walk + bow;
  const dir = [Math.sin(lean), Math.cos(lean)];         // along the torso: [f, y]
  const hip = [0, D.thigh + D.shin, -0.3 * D.torso * Math.sin(bow)];   // [x, y, f]: in a bow the hips go back for balance
  const feet = [];
  for (const s of [-1, 1]) {
    const ph = phase + (s > 0 ? 0 : Math.PI);
    const th = GAIT.swing * walk * Math.sin(ph) + sit * 1.35;                     // thigh swing, forward positive
    const kn = GAIT.knee * walk * Math.max(0, Math.cos(ph)) + sit * 1.35;         // the knee bends while the leg swings forward
    const h = [s * D.hipX, hip[1], hip[2]];
    const knee = [h[0], h[1] - D.thigh * Math.cos(th), h[2] + D.thigh * Math.sin(th)];
    const ank = [h[0], knee[1] - D.shin * Math.cos(th - kn), knee[2] + D.shin * Math.sin(th - kn)];
    const toe = [h[0], ank[1], ank[2] + D.foot];
    bars.push([h, knee, D.thick], [knee, ank, D.thick], [ank, toe, D.thick]);
    feet.push(ank[1]);
  }
  const hipP = [0, hip[1], hip[2]];
  const neck = [0, hip[1] + D.torso * dir[1], hip[2] + D.torso * dir[0]];
  bars.push([hipP, neck, D.torsoThick]);
  const sh = [0, hip[1] + 0.9 * D.torso * dir[1], hip[2] + 0.9 * D.torso * dir[0]];
  // `arms(sh)` replaces the swinging arms (the Griefer trollface gunman holds a launcher): returns the bars of both arms and whatever else the caller wants back
  const custom = arms ? arms(sh) : null;
  if (custom) bars.push(...custom.bars);
  else for (const s of [-1, 1]) {
    const ph = phase + (s > 0 ? Math.PI : 0);          // arms swing against the leg on the same side
    const a = GAIT.arm * walk * -Math.sin(ph) + 0.08;
    const e = 0.15 + 0.7 * walk * Math.max(0, Math.cos(ph));
    const s0 = [s * D.shX, sh[1], sh[2]];
    const el = [s0[0] + s * 4, s0[1] - D.upper * Math.cos(a), s0[2] + D.upper * Math.sin(a)];
    const ha = [el[0] + s * 3, el[1] - D.fore * Math.cos(a + e), el[2] + D.fore * Math.sin(a + e)];
    bars.push([s0, el, D.thick], [el, ha, D.thick]);
  }
  const hc = [0, neck[1] + (headH / 2 + 2) * dir[1], neck[2] + (headH / 2 + 2) * dir[0]];
  // feet on the ground (the bars are D.thick thick)
  const lift = D.thick / 2 - Math.min(...feet);
  for (const b of bars) { b[0][1] += lift; b[1][1] += lift; }
  return { bars, head: { y: hc[1] + lift, f: hc[2], pitch: lean }, lift, custom };
}

export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Bars -> one mesh (verts [x,y,z...], tris [a,b,c,colour...]); z = -f. Both sides of a flat-coloured prop are drawn. */
export function meshOf(bars) {
  const verts = [], tris = [];
  for (const [p, q, t] of bars) {
    const a = [p[0], p[1], -p[2]], b = [q[0], q[1], -q[2]];
    const d = norm(sub(b, a));
    const u = norm(cross(d, Math.abs(d[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0]));
    const w = cross(d, u);
    const base = verts.length / 3;
    for (const e of [a, b]) {
      for (const [su, sw] of [[1, 1], [-1, 1], [-1, -1], [1, -1]]) {
        verts.push(e[0] + (u[0] * su + w[0] * sw) * t / 2, e[1] + (u[1] * su + w[1] * sw) * t / 2, e[2] + (u[2] * su + w[2] * sw) * t / 2);
      }
    }
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      tris.push(base + i, base + j, base + 4 + j, 0, base + i, base + 4 + j, base + 4 + i, 0);
    }
  }
  return { verts, tris };
}

function poseSet() {
  const mk = (params) => { const s = skeleton(params); return { ...meshOf(s.bars), head: s.head }; };
  return {
    walk: Array.from({ length: WALK_POSES }, (_, i) => mk({ phase: (i / WALK_POSES) * 2 * Math.PI, walk: 1 })),
    sit: SIT_POSES.map((sit) => mk({ sit })),
    bow: BOW_POSES.map((bow) => mk({ bow })),
  };
}

// -- the head ----------------------------------------------------------------------------------------------------------------
/**
 * Loads the picture and builds the head: { verts, uvs, tris, pix, w, h, aspect (height / width) }, `width` units wide, centred on the middle of the face, facing -z.
 * The outline is the farthest dark pixel (the black line art) in each of HEAD_FAN directions from the middle of the line art, so the head
 * is the shape of the face and not of the picture's rectangle (the picture is drawn on white, so it doesn't matter whether its
 * background is transparent). The colours come from the picture.
 */
export async function loadHead(width, src = new URL("../assets/trollface.png", import.meta.url)) {
  const img = await new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error("could not load " + String(src)));
    im.src = String(src);
  });
  const W = img.naturalWidth, H = img.naturalHeight;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.fillStyle = "#fff";
  g.fillRect(0, 0, W, H);
  g.drawImage(img, 0, 0);
  const rgba = g.getImageData(0, 0, W, H).data;
  const ink = (x, y) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return false;
    const i = (Math.round(y) * W + Math.round(x)) * 4;
    return rgba[i] + rgba[i + 1] + rgba[i + 2] < 3 * 150;
  };
  let x0 = W, x1 = 0, y0 = H, y1 = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (ink(x, y)) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, k = width / (x1 - x0 + 1);

  // texture: the picture in the first FACE_ROWS rows, solid black below (the back of the head and its rim point there)
  const vOf = (py) => 1 - (py / H) * (FACE_ROWS / HEAD_TEX);          // v = 0 is the bottom row of the texture
  const vBlack = 1 - (FACE_ROWS + (HEAD_TEX - FACE_ROWS) / 2) / HEAD_TEX;
  const dz = HEAD_DEPTH / 2;
  const ring = [];                                                    // [x, y, u, v] of the outline
  const reach = Math.hypot(W, H);
  for (let i = 0; i < HEAD_FAN; i++) {
    const a = (i / HEAD_FAN) * 2 * Math.PI, ux = Math.cos(a), uy = Math.sin(a);
    let r = 0;
    for (let t = reach; t > 0; t -= 1) if (ink(cx + ux * t, cy + uy * t)) { r = t; break; }
    r += 0.5;                                  // keep the outline line itself
    const px = cx + ux * r, py = cy + uy * r;
    ring.push([(px - cx) * k, -(py - cy) * k, px / W, vOf(py)]);
  }
  // vertices: 0 = middle of the face (front), 1..N = its rim (front), N+1 = middle of the back, N+2..2N+1 = the back's rim
  const N = HEAD_FAN, verts = [0, 0, -dz], uvs = [cx / W, vOf(cy)];
  for (const [x, y, u, v] of ring) { verts.push(x, y, -dz); uvs.push(u, v); }
  // the back's texture coordinates must not collapse to one point (the renderer needs a real triangle in the picture to map), so they
  // are spread over a small area well inside the black rows
  const hx = Math.max(...ring.map((p) => Math.abs(p[0]))), hy = Math.max(...ring.map((p) => Math.abs(p[1])));
  const blackUV = (x, y) => [0.5 + 0.4 * x / hx, vBlack + 0.04 * y / hy];
  verts.push(0, 0, dz); uvs.push(...blackUV(0, 0));
  for (const [x, y] of ring) { verts.push(x, y, dz); uvs.push(...blackUV(x, y)); }
  // 2N+2..3N+1: the front rim again, for the rim band (black all the way, instead of running from the picture's line art to black)
  for (const [x, y] of ring) { verts.push(x, y, -dz); uvs.push(...blackUV(x, y)); }
  // Only one side of a textured face is drawn. Front fan (0, b, a) is the one checked in the game to show from the front (-z); every
  // other triangle is wound like it, i.e. facing the side `want` points to.
  const V = (n) => [verts[n * 3], verts[n * 3 + 1], verts[n * 3 + 2]];
  const frontCross = (tri) => {
    const [p, q, r] = tri.map(V), u = sub(q, p), w = sub(r, p);
    return cross(u, w);
  };
  const K = Math.sign(frontCross([0, 2, 1])[2] * -1);                 // the sign that means "faces -z" for a triangle wound like (0, 2, 1)
  const facing = (tri, want) => {
    const c = frontCross(tri), dot = c[0] * want[0] + c[1] * want[1] + c[2] * want[2];
    return Math.sign(dot) === K ? tri : [tri[0], tri[2], tri[1]];
  };
  const tris = [];
  for (let i = 0; i < N; i++) {
    const a = 1 + i, b = 1 + ((i + 1) % N), a2 = N + 2 + i, b2 = N + 2 + ((i + 1) % N), a3 = 2 * N + 2 + i, b3 = 2 * N + 2 + ((i + 1) % N);
    tris.push(...[0, b, a]);                                          // the face
    tris.push(...facing([N + 1, a2, b2], [0, 0, 1]));                 // the back
    // the rim: outwards from the middle of the face
    const mx = (ring[i][0] + ring[(i + 1) % N][0]) / 2, my = (ring[i][1] + ring[(i + 1) % N][1]) / 2;
    tris.push(...facing([a3, b3, b2], [mx, my, 0]), ...facing([a3, b2, a2], [mx, my, 0]));
  }

  const t = document.createElement("canvas");
  t.width = HEAD_TEX; t.height = HEAD_TEX;
  const tg = t.getContext("2d", { willReadFrequently: true });
  tg.fillStyle = "#000";
  tg.fillRect(0, 0, HEAD_TEX, HEAD_TEX);
  tg.fillStyle = "#fff";
  tg.fillRect(0, 0, HEAD_TEX, FACE_ROWS);
  tg.drawImage(img, 0, 0, HEAD_TEX, FACE_ROWS);
  const d = tg.getImageData(0, 0, HEAD_TEX, HEAD_TEX).data;
  const pix = new Array(HEAD_TEX * HEAD_TEX);
  for (let i = 0; i < pix.length; i++) pix[i] = (d[i * 4] << 16) | (d[i * 4 + 1] << 8) | d[i * 4 + 2];
  return { verts, uvs, tris, pix, w: HEAD_TEX, h: HEAD_TEX, aspect: (y1 - y0 + 1) / (x1 - x0 + 1) };
}

// -- the walker --------------------------------------------------------------------------------------------------------------
/** Plays the whole scene. `ctx` is the effect's context, `head` comes from loadHead(). `ground(x, z)` gives the terrain height. */
export class StickWalker {
  constructor(ctx, head, ground) {
    const { game } = ctx;
    this.ctx = ctx;
    this.ground = ground;
    this.poses = poseSet();
    this.props = [];
    this.headProp = -1;
    this.shown = null;                        // the pose mesh now visible
    this.done = true;
    for (const group of Object.values(this.poses)) {
      for (const p of group) {
        const n = game.spawnProp(p.verts, p.tris, INK);
        p.n = n;
        if (n >= 0) { this.props.push(n); this.#set(n, "visible", false); }
      }
    }
    this.headProp = game.spawnTexProp(head.verts, head.uvs, head.tris, head.pix, head.w, head.h);
    if (this.headProp >= 0) { this.props.push(this.headProp); this.#set(this.headProp, "visible", false); }
    this.ok = this.headProp >= 0 && this.props.length > 1;
  }

  #set(n, prop, v) { this.ctx.bridge.set(`${PHYS}::props.${n}.${prop}`, v); }

  /**
   * Starts the scene: the man sits at `seat`, gets out through `door` (both [x, z]), walks to `stand` and bows towards `facing` (a unit
   * vector [x, z], towards the monument), then goes back the same way.
   */
  start(seat, door, stand, facing) {
    this.seat = seat; this.door = door; this.stand = stand; this.facing = facing;
    const len = Math.hypot(stand[0] - door[0], stand[1] - door[1]);
    this.walkSpeed = clamp(len / WALK_TARGET_S, WALK_MIN, WALK_MAX);
    this.walkS = len / this.walkSpeed;
    this.dirOut = len > 1 ? [(stand[0] - door[0]) / len, (stand[1] - door[1]) / len] : facing;
    this.t = 0;
    this.done = false;
    this.total = EXIT_S + this.walkS + BOW_DOWN_S + BOW_HOLD_S + BOW_UP_S + this.walkS + EXIT_S;
  }

  /**
   * Plays a script instead of the monument scene (the drone effect: out of the car, over to a vehicle and up into it, and back). `steps`:
   *   { kind: "out", from, to, dir }      rises out of a seat at `from` and stands at `to`           (EXIT_S)
   *   { kind: "in",  from, to, dir }      goes from `from` down into a seat at `to`                  (EXIT_S)
   *   { kind: "walk", from, to, speed? }  walks (units/s; WALK_MIN..WALK_MAX by default 260)
   *   { kind: "climb", from, to, y0, y1, dur, dir }  goes from `from` at height y0 above the ground to `to` at y1, legs walking (a ladder)
   *   { kind: "stand", at, dir, dur }     stands still
   * Positions are [x, z]. update() advances it and returns true when it is over (the man is hidden then). `this.now` = { x, z, y, dir } is
   * where he is (y = height above the ground, dir = heading [x, z]), for a camera following him.
   */
  playScript(steps) {
    let t0 = 0;
    this.script = steps.map((s) => {
      let dur = s.dur;
      if (s.kind === "out" || s.kind === "in") dur = EXIT_S;
      if (s.kind === "walk") {
        const len = Math.hypot(s.to[0] - s.from[0], s.to[1] - s.from[1]);
        s.speed = s.speed || 260;
        dur = Math.max(0.05, len / s.speed);
      }
      const st = { ...s, dur, t0 };
      t0 += dur;
      return st;
    });
    this.scriptTotal = t0;
    this.t = 0;
    this.done = false;
  }

  #scriptStep(dtMs) {
    this.t += dtMs / 1000;
    if (this.t >= this.scriptTotal) { this.hide(); this.done = true; this.script = null; return true; }
    const st = this.script.findLast((s) => s.t0 <= this.t) || this.script[0];
    const k = clamp((this.t - st.t0) / st.dur, 0, 1);
    const lerp2 = (a, b, u) => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
    const sitPose = (u) => this.poses.sit[Math.min(SIT_POSES.length - 1, Math.floor(clamp(u, 0, 0.999) * SIT_POSES.length))];
    const heading = (a, b) => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]); return l > 1 ? [(b[0] - a[0]) / l, (b[1] - a[1]) / l] : null; };
    let pos, dir = st.dir || [0, -1], pose, lift = 0;
    switch (st.kind) {
      case "out":
        pos = lerp2(st.from, st.to, k);
        pose = k < 0.75 ? sitPose(k / 0.75) : this.poses.bow[0];
        break;
      case "in":
        pos = lerp2(st.from, st.to, k);
        pose = k < 0.25 ? this.poses.bow[0] : sitPose(1 - (k - 0.25) / 0.75);
        break;
      case "walk":
        pos = lerp2(st.from, st.to, k);
        dir = heading(st.from, st.to) || dir;
        pose = this.walkPose(k * st.dur * st.speed);
        break;
      case "climb":
        pos = lerp2(st.from, st.to, k);
        lift = st.y0 + (st.y1 - st.y0) * k;
        pose = this.walkPose(k * st.dur * 190);
        break;
      default:
        pos = st.at;
        pose = this.poses.bow[0];
    }
    this.now = { x: pos[0], z: pos[1], y: lift, dir };
    this.place(pose, pos, dir, lift);
    return false;
  }

  /** Advances the scene by dtMs; returns true once the man is back in the car. */
  update(dtMs) {
    if (this.done) return true;
    if (this.script) return this.#scriptStep(dtMs);
    this.t += dtMs / 1000;
    let t = this.t;
    if (t >= this.total) { this.hide(); this.done = true; return true; }
    const lerp2 = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
    let pos, dir = this.dirOut, pose;
    const sitPose = (k) => this.poses.sit[Math.min(SIT_POSES.length - 1, Math.floor(clamp(k, 0, 0.999) * SIT_POSES.length))];
    // 1. out of the car
    if (t < EXIT_S) {
      const k = t / EXIT_S;
      pos = lerp2(this.seat, this.door, k);
      pose = k < 0.75 ? sitPose(k / 0.75) : this.poses.bow[0];          // rises out of the seat, then stands
    } else if ((t -= EXIT_S) < this.walkS) {
      // 2. walks to the monument
      const travelled = t * this.walkSpeed, k = t / this.walkS;
      pos = lerp2(this.door, this.stand, k);
      pose = this.walkPose(travelled);
    } else if ((t -= this.walkS) < BOW_DOWN_S + BOW_HOLD_S + BOW_UP_S) {
      // 3. the bow, facing the monument
      pos = this.stand; dir = this.facing;
      const up = t > BOW_DOWN_S + BOW_HOLD_S;
      const k = t < BOW_DOWN_S ? t / BOW_DOWN_S : up ? 1 - (t - BOW_DOWN_S - BOW_HOLD_S) / BOW_UP_S : 1;
      const i = Math.min(BOW_POSES.length - 1, Math.floor(clamp(k, 0, 1) * BOW_POSES.length));
      pose = this.poses.bow[i];
    } else if ((t -= BOW_DOWN_S + BOW_HOLD_S + BOW_UP_S) < this.walkS) {
      // 4. back to the car
      const travelled = t * this.walkSpeed, k = t / this.walkS;
      pos = lerp2(this.stand, this.door, k);
      dir = [-this.dirOut[0], -this.dirOut[1]];
      pose = this.walkPose(travelled);
    } else {
      // 5. and in
      t -= this.walkS;
      const k = t / EXIT_S;
      pos = lerp2(this.door, this.seat, k);
      dir = [-this.dirOut[0], -this.dirOut[1]];
      pose = k < 0.25 ? this.poses.bow[0] : sitPose(1 - (k - 0.25) / 0.75);
    }
    this.place(pose, pos, dir);
    return false;
  }

  walkPose(travelled) {
    const cycle = (travelled / STRIDE) % 1;
    return this.poses.walk[Math.floor(cycle * WALK_POSES) % WALK_POSES];
  }

  place(pose, pos, dir, lift = 0) {
    if (pose.n < 0) return;
    const [x, z] = pos;
    const y = this.ground(x, z) + lift;
    const rot = Math.atan2(-dir[0], -dir[1]);
    this.#set(pose.n, "x", x); this.#set(pose.n, "z", z); this.#set(pose.n, "y", y);
    this.#set(pose.n, "rotationY", rot * rad2deg);
    if (this.shown !== pose) {
      this.#set(pose.n, "visible", true);
      if (this.shown) this.#set(this.shown.n, "visible", false);
      else this.#set(this.headProp, "visible", true);
      this.shown = pose;
    }
    // the head: where this pose's head is
    const h = pose.head;
    this.#set(this.headProp, "x", x - Math.sin(rot) * h.f);
    this.#set(this.headProp, "z", z - Math.cos(rot) * h.f);
    this.#set(this.headProp, "y", y + h.y);
    this.#set(this.headProp, "rotationY", rot * rad2deg);                    // the head looks where the body does ...
    this.#set(this.headProp, "rotationX", PITCH_SIGN * h.pitch * rad2deg);   // ... and nods with the torso
  }

  /** Hides the man (everything stays spawned). */
  hide() {
    if (this.shown) { this.#set(this.shown.n, "visible", false); this.#set(this.headProp, "visible", false); this.shown = null; }
  }

  /** The meshes are the effect's props: it drops them. */
  get propNumbers() { return this.props; }
}
