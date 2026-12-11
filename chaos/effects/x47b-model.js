// The Northrop Grumman X-47B that flies by in the sky before the "Flying american junk" effect (cheapest-american-drone.js).
//
// chaos/assets/x47b.json is made from the Sketchfab FBX with tools/x47b/bake.py (Blender; the spread-wing aircraft without its landing
// gear, ~1300 triangles, flat colours sampled from the diffuse texture with a fixed light baked in): `verts`, `tris` ([a, b, c, colour, ...],
// clockwise seen from outside), `pal`, `size` { len, wid, h }.
// Model space: x sideways, y up, front towards -z, 65 units a metre (the wing span is ~1330 units, the player's car ~300). Origin in the middle of the box.

const BASE = new URL("../assets/", import.meta.url);

export async function loadX47b() {
  const r = await fetch(new URL("x47b.json", BASE));
  if (!r.ok) throw new Error("x47b.json: " + r.status);
  return r.json();
}
