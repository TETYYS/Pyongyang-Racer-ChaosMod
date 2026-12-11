// The Flakpanzer Gepard (a self-propelled anti-aircraft gun) of the "Flying american junk" effect (cheapest-american-drone.js).
//
// chaos/assets/spaag.json is made from the low-poly glTF model with tools/spaag/bake.py (Blender: voxel remesh + decimation, flat colours
// sampled from the painted textures, a fixed light baked into them): `lods` (~5500 and ~2000 triangles, nearest first: Papervision draws
// every triangle in AS3), `pal`, `muzzle` (front end of the right gun barrel), `size` { len, wid, h }.
// Model space: x sideways, y up, front towards -z, 65 units a metre (the hull is ~530 long, the player's car ~300). Origin on the ground
// under the middle of the hull.

const BASE = new URL("../assets/", import.meta.url);

export async function loadSpaag() {
  const r = await fetch(new URL("spaag.json", BASE));
  if (!r.ok) throw new Error("spaag.json: " + r.status);
  return r.json();
}

/** The single-shot clips of the gun (chaos/assets/flak_shot_N.wav, split from the recording by tools/spaag/split_shots.mjs). */
export async function loadShotList() {
  try {
    const r = await fetch(new URL("flak_shots.json", BASE));
    if (r.ok) return (await r.json()).map((s) => s.name);
  } catch (e) { /* use the default list */ }
  return Array.from({ length: 10 }, (_, i) => `flak_shot_${i + 1}.wav`);
}
