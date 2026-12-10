// The statue of the Monument effect (kim-monument.js): a photogrammetry scan of a bronze statue (one of the two mirrored statues in the
// scan), reduced to a few hundred triangles and a baked colour picture with Blender (the original is 800,000 triangles and a 2048 x 2048
// texture; see tools/statue/README.md). The result is chaos/assets/kim-statue.json ({ verts, uvs, tris, size }) and kim-statue.png.
//
// Model space as in police-van-model.js: x = sideways, y = up (0 = the statue's feet), the statue faces -z (so rotationY =
// atan2(-hx, -hz) turns it to face heading (hx, hz)). The file is in metres, loadStatue() scales it to game units.

// Flip these if the statue shows up inside out / mirrored in the game.
const FLIP_WINDING = true;                      // same renderer convention as bus-model.js / police-van-model.js
const FEET = 0.04;                              // the lowest 4% of the figure is its feet
const FLIP_V = false;                           // v = 0 at the bottom of the picture (as in Blender)?

/** Loads the mesh and the picture. Resolves { verts, uvs, tris, pix, w, h, size: [width, height, depth] } scaled so the statue is `height` units tall. */
export async function loadStatue(height, base = new URL("../assets/", import.meta.url)) {
  const [mesh, img] = await Promise.all([
    fetch(new URL("kim-statue.json", base)).then((r) => { if (!r.ok) throw new Error("kim-statue.json: " + r.status); return r.json(); }),
    new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error("could not load kim-statue.png"));
      im.src = String(new URL("kim-statue.png", base));
    }),
  ]);
  const k = height / mesh.size[1];
  const verts = mesh.verts.map((v) => v * k);
  // the scan is centred on the figure's bounding box (the raised arm and the leaning torso shift it): put the feet in the middle instead
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < verts.length; i += 3) {
    if (verts[i + 1] > height * FEET) continue;
    x0 = Math.min(x0, verts[i]); x1 = Math.max(x1, verts[i]);
    z0 = Math.min(z0, verts[i + 2]); z1 = Math.max(z1, verts[i + 2]);
  }
  for (let i = 0; i < verts.length; i += 3) { verts[i] -= (x0 + x1) / 2; verts[i + 2] -= (z0 + z1) / 2; }
  const uvs = FLIP_V ? mesh.uvs.map((v, i) => (i & 1 ? 1 - v : v)) : mesh.uvs.slice();
  const tris = mesh.tris.slice();
  if (FLIP_WINDING) for (let i = 0; i < tris.length; i += 3) { const t = tris[i + 1]; tris[i + 1] = tris[i + 2]; tris[i + 2] = t; }

  const w = img.naturalWidth, h = img.naturalHeight;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, w, h).data;
  const pix = new Array(w * h);
  for (let i = 0; i < pix.length; i++) pix[i] = (d[i * 4] << 16) | (d[i * 4 + 1] << 8) | d[i * 4 + 2];
  return { verts, uvs, tris, pix, w, h, size: mesh.size.map((v) => v * k) };
}
