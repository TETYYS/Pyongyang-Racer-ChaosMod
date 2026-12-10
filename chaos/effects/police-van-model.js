// Police van for the Military Checkpoint effect: a textured model built from chaos/assets/police-van.png.
//
// The picture is an unwrapped model (two variants stacked: POLIZEI on top, POLICE below). Only the top half
// (256 x 128) is used. The pieces we need are cut out of it by pixel rectangles (PIECE below): the side with
// the stripe and the windows, the roof with "PD-81", the rear doors and the windscreen. The shape follows the
// van's side view: a low bonnet at the front, a sloping windscreen rising to the roof, a flat roof and a
// vertical rear. The pieces don't overlap (the renderer sorts triangles painter-style). It is sent to the game
// with chaosmod.CarPhysics.spawnTexProp() (tools/carphysics.py).
//
// Model space: x = sideways, y = up (0 = road), nose towards -z (the same as the traffic cars, so
// rotationY = atan2(-hx, -hz) turns it to face heading (hx, hz)).

export const ATLAS_W = 256, ATLAS_H = 128;      // the part of the picture that is used (top half)

// Size of the van in game units (the player's car is ~140 x 300).
const HALF_W = 74;
const HALF_L = 205;
const Y0 = 12, Y1 = 178;                        // underside / roof

// Side view in picture pixels (x to the right, y down; the nose is at the left): x 100..256, y 44..98.
//   (100,64) bonnet -> (BASE_X,64) foot of the windscreen -> (ROOF_X,44) roof -> (256,44) tail
// The patch of the picture above the bonnet (x 100..128, y 42..65) is a wheel belonging to another part of the
// unwrapped model and is not used.
const UNDERBODY = 0x2b2b2b;
const SIDE = { x0: 100, x1: 256, top: 44, bonnet: 64, bottom: 98, baseX: 128, roofX: 158 };

// Circles in picture pixels: the wheel image in its own patch, and the front wheel arch it is copied into
// (the rear wheel, at about (231, 90) with radius 9, is part of the side view).
const FRONT_WHEEL = { src: { cx: 114, cy: 52.7, r: 11 }, dst: { cx: 114.5, cy: 90, r: 9.5 } };

// Rectangles of the picture: [x0, y0, x1, y1] in pixels.
const PIECE = {
  sideLower: [SIDE.x0, SIDE.bonnet, SIDE.x1, SIDE.bottom],   // stripe, "POLIZEI", wheel arches and wheels
  roof: [SIDE.roofX, 3, 256, 43],   // "PD-81"; the nose is at the left
  rear: [5, 44, 66, 98],            // rear window, stripe, bumper
  screen: [104, 10, 138, 40],       // windscreen (dark glass)
  bumper: [5, 66, 66, 98],          // stripe + bumper, for the front of the nose
  bonnet: [200, 10, 230, 20],       // plain body grey, for the top of the bonnet
};

// Flip these if the van shows up mirrored / upside down / inside out in the game.
const FLIP_V = true;                            // v = 0 at the top of the picture?
const FLIP_WINDING = true;                      // same renderer convention as bus-model.js

/** Builds the mesh. Returns { verts, uvs, tris, size: [width, length] }. */
export function buildVan() {
  const verts = [], uvs = [], tris = [];

  const uv = (px, py) => [px / ATLAS_W, FLIP_V ? 1 - py / ATLAS_H : py / ATLAS_H];

  // One rectangle. p = four corners in order around the face, t = the matching picture pixels.
  const quad = (p, t, outward) => {
    const a = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
    const b = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
    const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const facing = n[0] * outward[0] + n[1] * outward[1] + n[2] * outward[2] > 0;
    const order = facing !== FLIP_WINDING ? [0, 1, 2, 3] : [0, 3, 2, 1];
    const base = verts.length / 3;
    for (const k of order) {
      verts.push(p[k][0], p[k][1], p[k][2]);
      uvs.push(...uv(t[k][0], t[k][1]));
    }
    tris.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  // pixel corners of a piece: top-left, top-right, bottom-right, bottom-left
  const px = (r, x0 = r[0], y0 = r[1], x1 = r[2], y1 = r[3]) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

  // The side view's pixel columns / rows are mapped linearly onto the length / height of the van.
  const zOf = (pxX) => -HALF_L + ((pxX - SIDE.x0) / (SIDE.x1 - SIDE.x0)) * 2 * HALF_L;
  const yOf = (pxY) => Y1 + (Y0 - Y1) * ((pxY - SIDE.top) / (SIDE.bottom - SIDE.top));
  const zNose = zOf(SIDE.x0), zBase = zOf(SIDE.baseX), zRoof = zOf(SIDE.roofX), zTail = zOf(SIDE.x1);
  const yBonnet = yOf(SIDE.bonnet);

  // sides: the picture's left edge is the nose; a viewer on the +x side has the nose on their left.
  // Below the bonnet line a rectangle; above it the quad from the foot of the windscreen up to the roof.
  const side = (x) => {
    const z = (pxX) => zOf(pxX);
    const out = [Math.sign(x), 0, 0];
    quad([[x, yOf(SIDE.bonnet), z(SIDE.x0)], [x, yOf(SIDE.bonnet), z(SIDE.x1)], [x, yOf(SIDE.bottom), z(SIDE.x1)], [x, yOf(SIDE.bottom), z(SIDE.x0)]],
      px(PIECE.sideLower), out);
    quad([[x, yOf(SIDE.bonnet), z(SIDE.baseX)], [x, yOf(SIDE.top), z(SIDE.roofX)], [x, yOf(SIDE.top), z(SIDE.x1)], [x, yOf(SIDE.bonnet), z(SIDE.x1)]],
      [[SIDE.baseX, SIDE.bonnet], [SIDE.roofX, SIDE.top], [SIDE.x1, SIDE.top], [SIDE.x1, SIDE.bonnet]], out);
  };
  // Both sides have the nose at -z (the profile has to match), so the far side (-x, away from the road the
  // van stands beside) shows the picture mirrored.
  side(HALF_W);
  side(-HALF_W);

  // nose (below the bonnet): stripe and bumper
  quad([[HALF_W, yBonnet, zNose], [-HALF_W, yBonnet, zNose], [-HALF_W, Y0, zNose], [HALF_W, Y0, zNose]], px(PIECE.bumper), [0, 0, -1]);
  // bonnet: flat, from the nose back to the foot of the windscreen
  quad([[HALF_W, yBonnet, zNose], [-HALF_W, yBonnet, zNose], [-HALF_W, yBonnet, zBase], [HALF_W, yBonnet, zBase]], px(PIECE.bonnet), [0, 1, 0]);
  // windscreen: slopes up and back to the roof; its normal points up and forwards
  quad([[HALF_W, Y1, zRoof], [-HALF_W, Y1, zRoof], [-HALF_W, yBonnet, zBase], [HALF_W, yBonnet, zBase]], px(PIECE.screen),
    [0, zRoof - zBase, -(Y1 - yBonnet)]);
  // roof: picture left = nose, picture top = the +x edge
  quad([[HALF_W, Y1, zRoof], [HALF_W, Y1, zTail], [-HALF_W, Y1, zTail], [-HALF_W, Y1, zRoof]], px(PIECE.roof), [0, 1, 0]);
  // tail
  quad([[HALF_W, Y1, zTail], [-HALF_W, Y1, zTail], [-HALF_W, Y0, zTail], [HALF_W, Y0, zTail]], px(PIECE.rear), [0, 0, 1]);

  return { verts, uvs, tris, size: [HALF_W * 2, HALF_L * 2] };
}

/** Loads the picture and returns the top half as { w, h, pix } with pix = 0xRRGGBB per pixel, row by row. */
export function loadVanPixels(url = new URL("../assets/police-van.png", import.meta.url)) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = ATLAS_W; c.height = ATLAS_H;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, ATLAS_W, ATLAS_H).data;
      const pix = new Array(ATLAS_W * ATLAS_H);
      for (let i = 0; i < pix.length; i++) pix[i] = (d[i * 4] << 16) | (d[i * 4 + 1] << 8) | d[i * 4 + 2];
      // the picture's white background shows beside the wheel arches on the lower edge of the side: make it underbody dark
      for (let y = 80; y < ATLAS_H; y++) {
        for (let x = SIDE.x0; x < ATLAS_W; x++) if ((pix[y * ATLAS_W + x] & 0xf8f8f8) === 0xf8f8f8) pix[y * ATLAS_W + x] = UNDERBODY;   // every channel >= 0xf8
      }
      // the front wheel of the side view is missing in the picture (the wheel image sits in a patch of its own
      // above the side view): copy it into the front wheel arch, scaled down to the size of the rear wheel
      const { src, dst } = FRONT_WHEEL;
      for (let y = Math.floor(dst.cy - dst.r); y <= Math.ceil(dst.cy + dst.r); y++) {
        for (let x = Math.floor(dst.cx - dst.r); x <= Math.ceil(dst.cx + dst.r); x++) {
          const dx = x + 0.5 - dst.cx, dy = y + 0.5 - dst.cy;
          if (dx * dx + dy * dy > dst.r * dst.r) continue;
          const sx = Math.floor(src.cx + (dx * src.r) / dst.r), sy = Math.floor(src.cy + (dy * src.r) / dst.r);
          pix[y * ATLAS_W + x] = pix[sy * ATLAS_W + sx];
        }
      }
      resolve({ w: ATLAS_W, h: ATLAS_H, pix });
    };
    img.onerror = () => reject(new Error("could not load " + url));
    img.src = String(url);
  });
}
