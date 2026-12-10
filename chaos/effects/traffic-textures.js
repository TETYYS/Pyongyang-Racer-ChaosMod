// Colour atlases of the traffic cars (traffic-cars.js), shared by Heavy Traffic and Road Rage.
//
// The parked cars of Pyongyang's map use them as terrain materials 4-9, but other courses have no such materials, so the
// pictures are kept as files (chaos/assets/traffic, copied out of 1.dat) and sent to the game as materials
// (chaosmod.CarPhysics.makeTrafficMat, tools/carphysics.py), once per page load. Every pixel crosses the bridge, so they go
// over at TEX_SIZE (the files are 512 x 512), one atlas per call of uploadAtlas() so the game does not stall.

import CARS from "./traffic-cars.js";

const DIR = "../assets/traffic/";
const TEX_SIZE = 256;

const loaded = new Map();     // file -> pixels, until uploaded
const material = new Map();   // file -> material number in the game (-1: the game refused it)
let started = false;

function loadPixels(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = c.height = TEX_SIZE;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(img, 0, 0, TEX_SIZE, TEX_SIZE);
      const d = g.getImageData(0, 0, TEX_SIZE, TEX_SIZE).data;
      const pix = new Array(TEX_SIZE * TEX_SIZE);
      for (let i = 0; i < pix.length; i++) pix[i] = (d[i * 4] << 16) | (d[i * 4 + 1] << 8) | d[i * 4 + 2];
      resolve(pix);
    };
    img.onerror = () => reject(new Error("cannot load " + file));
    img.src = new URL(DIR + file, import.meta.url).href;
  });
}

/** Starts loading the pictures (call from start()). */
export function ensureAtlases() {
  if (started) return;
  started = true;
  for (const kind of Object.keys(CARS)) {
    for (const file of CARS[kind].tex) {
      loadPixels(file).then((pix) => loaded.set(file, pix), (e) => console.warn("[chaos] traffic car picture:", e));
    }
  }
}

/** Turns one loaded picture into a game material per call (call from tick()). */
export function uploadAtlas(ctx) {
  for (const [file, pix] of loaded) {
    loaded.delete(file);
    const n = ctx.game.makeTrafficMaterial(pix, TEX_SIZE, TEX_SIZE);
    material.set(file, n);
    if (n < 0) ctx.log?.("traffic car picture failed: " + ctx.game.getPhysics("lastError"));
    return;
  }
}

/** A material number for a car mesh of traffic-cars.js (random colour among the ones that are ready), or -1 if none is yet. */
export function pickMaterial(mesh) {
  const ready = mesh.tex.map((f) => material.get(f)).filter((n) => n >= 0);
  return ready.length ? ready[Math.floor(Math.random() * ready.length)] : -1;
}

/** Material number of one atlas file (e.g. "suv_yellow.png"), or -1 if it is not uploaded (yet). */
export function materialOf(file) {
  return material.get(file) ?? -1;
}
