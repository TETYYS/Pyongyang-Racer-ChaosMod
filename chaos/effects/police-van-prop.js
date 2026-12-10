// The police van as a moving prop, shared by Traffic stop and Police Chase: the textured van of the Military Checkpoint
// (police-van-model.js) with a flashing red/blue roof bar made of two flat-coloured boxes (spawnProp).
//
// The game moves the van and its lights itself, once per game tick like the player and the camera (CarPhysics.setVel / stepKin):
// a prop nudged every browser frame glides while the camera steps at 12 Hz, which looks laggy. placeVan() sets velocity, height and
// heading; `teleport` writes the position as well (a new van, or a correction); otherwise readVan() reads the position back.
// A van is { x, z, hx, hz, speed, ... (chase.js) } plus n (the body's prop number), lights, w, l, y.

import { buildVan, loadVanPixels } from "./police-van-model.js";
import { playerPose } from "../track.js";
import { sounds } from "../sound.js";

const SIREN = "police_siren.mp3";
const SIREN_GAIN = 0.8;                       // at the loudest
const SIREN_NEAR = 2000, SIREN_FAR = 14000;   // units: full volume within NEAR, fading to SIREN_MIN_GAIN at FAR
const SIREN_MIN_GAIN = 0.1;
const PHYS = "chaosmod.CarPhysics";
const FLASH_MS = 170;
const ROOF_Y = 178;                           // top of the van model (police-van-model.js)
const rad2deg = 180 / Math.PI;

let vanPixels = null;                         // { w, h, pix } once the picture has loaded
let vanLoading = null;

/** Starts loading the van's picture (call from start()); vanReady() tells when it is there. */
export function ensureVanPixels() {
  if (vanPixels || vanLoading) return;
  vanLoading = loadVanPixels().then((p) => { vanPixels = p; }, (e) => { console.warn("[chaos] police van picture:", e); })
    .finally(() => { vanLoading = null; });
}

export const vanReady = () => vanPixels !== null;

/** One light of the roof bar: a box x0..x1 on the roof, two colours (sides, top). */
function buildLight(x0, x1) {
  const z0 = 70, z1 = 112, y0 = ROOF_Y, y1 = ROOF_Y + 24;
  const verts = [], tris = [];
  for (const y of [y0, y1]) for (const z of [z0, z1]) for (const x of [x0, x1]) verts.push(x, y, z);
  // vertex index = (y1 ? 4 : 0) + (z1 ? 2 : 0) + (x1 ? 1 : 0)
  const face = (a, c, d, e, col) => tris.push(a, c, d, col, a, d, e, col);
  face(4, 5, 7, 6, 1);       // top
  face(0, 1, 5, 4, 0);       // -z
  face(2, 3, 7, 6, 0);       // +z
  face(0, 2, 6, 4, 0);       // -x
  face(1, 3, 7, 5, 0);       // +x
  return { verts, tris };
}

function heightAt(ctx, x, z, fallback) {
  const y = ctx.bridge.call(ctx.game.client("m_Terrain.GetHeightInfo"), [x, z]);
  return typeof y === "number" ? y : fallback;
}

/** Makes the van's meshes for `car` (sets car.n, car.lights, car.w, car.l). False if the game refused. */
export function createVan(ctx, car) {
  const { game } = ctx;
  const model = buildVan();
  const n = game.spawnTexProp(model.verts, model.uvs, model.tris, vanPixels.pix, vanPixels.w, vanPixels.h);
  if (n < 0) { ctx.log?.("police van failed: " + game.getPhysics("lastError")); return false; }
  car.n = n;
  car.siren = sounds.loop(SIREN, { gain: 0 });      // louder the closer the van is (flashVan)
  car.w = model.size[0];
  car.l = model.size[1];
  car.lights = [];
  for (const [x0, x1, pal] of [[-50, -6, [0xb01010, 0xff3030]], [6, 50, [0x1030b0, 0x4a7aff]]]) {
    const m = buildLight(x0, x1);
    const ln = game.spawnProp(m.verts, m.tris, pal);
    if (ln >= 0) car.lights.push(ln);
  }
  return true;
}

/** Height, heading and velocity of the van and its lights; `teleport` also writes the position. */
export function placeVan(ctx, car, teleport = false) {
  const { bridge, game } = ctx;
  const y = heightAt(ctx, car.x, car.z, car.y ?? 0);
  car.y = y;
  const rot = Math.atan2(-car.hx, -car.hz) * rad2deg;
  for (const n of [car.n, ...car.lights]) {
    const m = `${PHYS}::props.${n}`;
    if (teleport) {
      bridge.set(`${m}.x`, car.x);
      bridge.set(`${m}.z`, car.z);
    }
    game.setMeshVelocity(1, n, car.hx * car.speed, car.hz * car.speed);
    bridge.set(`${m}.y`, y);
    bridge.set(`${m}.rotationY`, rot);
  }
}

/** Where the game has moved the van to. */
export function readVan(ctx, car) {
  car.x = ctx.bridge.num(`${PHYS}::props.${car.n}.x`, car.x);
  car.z = ctx.bridge.num(`${PHYS}::props.${car.n}.z`, car.z);
}

/** Alternates the two roof lights (and sets the siren's volume from the distance to you; call once per tick). */
export function flashVan(ctx, car, dtMs) {
  if (!car) return;
  if (car.siren) {
    const p = playerPose(ctx);
    const d = Math.hypot(car.x - p.x, car.z - p.z);
    const k = Math.min(1, Math.max(0, (d - SIREN_NEAR) / (SIREN_FAR - SIREN_NEAR)));
    car.siren.setGain(SIREN_GAIN * (1 - k * (1 - SIREN_MIN_GAIN)));
  }
  if (car.lights.length < 2) return;
  car.flashAcc = (car.flashAcc ?? FLASH_MS) + dtMs;
  if (car.flashAcc < FLASH_MS) return;
  car.flashAcc = 0;
  car.flashRed = !car.flashRed;
  ctx.bridge.set(`${PHYS}::props.${car.lights[0]}.visible`, car.flashRed);
  ctx.bridge.set(`${PHYS}::props.${car.lights[1]}.visible`, !car.flashRed);
}

export function dropVan(ctx, car) {
  if (!car) return;
  car.siren?.stop();
  car.siren = null;
  ctx.game.dropProp(car.n);
  for (const n of car.lights) ctx.game.dropProp(n);
}
