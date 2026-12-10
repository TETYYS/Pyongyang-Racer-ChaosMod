// Line of sight over the level's drawn meshes (buildings, hills, landmarks, the ground), for the Ambush effect.
// The data (chaos/assets/los-<track>.json) is made by tools/ambush/los.py from the level file: every triangle of terrain.map and
// boundary.map in a square grid, and the road spots a vehicle can park on (with the point it drives in from).
//
//   const los = await loadLos(trackId);   // null if there is no file for the track
//   los.clear(ax, ay, az, bx, by, bz)     // true if nothing is in the way
//   los.clear(..., true)                  // walls only (steep triangles: buildings, monuments; not the ground) - for things flying low
//   los.spots                             // [{ x, y, z, ax, az }]

const cache = new Map();

export function loadLos(track) {
  if (!cache.has(track)) {
    cache.set(track, fetch(new URL(`./assets/los-${track}.json`, import.meta.url))
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d ? new Los(d) : null))
      .catch((e) => { console.warn("[chaos] los:", e); return null; }));
  }
  return cache.get(track);
}

class Los {
  constructor(d) {
    this.cell = d.cell; this.ox = d.ox; this.oz = d.oz;
    this.t = Float64Array.from(d.tris);
    this.cells = new Map(Object.entries(d.cells).map(([k, v]) => [k, Int32Array.from(v)]));
    this.spots = [];
    for (let i = 0; i < d.spots.length; i += 5) {
      const s = d.spots;
      this.spots.push({ x: s[i], y: s[i + 1], z: s[i + 2], ax: s[i + 3], az: s[i + 4] });
    }
    this.mark = new Uint32Array(this.t.length / 9);   // triangles already tested in this query
    // steep triangles (|normal.y| < 0.7): walls, not ground; something flying low over the ground (it follows the heightmap, which is
    // not exactly the drawn ground) is only stopped by these
    this.steep = new Uint8Array(this.t.length / 9);
    for (let k = 0, i = 0; k < this.steep.length; k++, i += 9) {
      const t = this.t;
      const ux = t[i + 3] - t[i], uy = t[i + 4] - t[i + 1], uz = t[i + 5] - t[i + 2], wx = t[i + 6] - t[i], wy = t[i + 7] - t[i + 1], wz = t[i + 8] - t[i + 2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      this.steep[k] = Math.abs(ny) < 0.7 * Math.hypot(nx, ny, nz) ? 1 : 0;
    }
    this.query = 0;
  }

  /** True if the segment a-b touches no triangle (its ends excluded by 20 units); `walls`: steep triangles only. */
  clear(ax, ay, az, bx, by, bz, walls = false) {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1) return true;
    const margin = 20 / len;
    const q = ++this.query;
    const steps = Math.ceil(len / (this.cell / 3)) + 1;
    for (let s = 0; s <= steps; s++) {
      const f = s / steps;
      const list = this.cells.get(Math.floor((ax + dx * f - this.ox) / this.cell) + "," + Math.floor((az + dz * f - this.oz) / this.cell));
      if (!list) continue;
      for (const k of list) {
        if (this.mark[k] === q) continue;
        this.mark[k] = q;
        if (walls && !this.steep[k]) continue;
        if (this.#hit(ax, ay, az, dx, dy, dz, k * 9, margin)) return false;
      }
    }
    return true;
  }

  // Moller-Trumbore: does a + t d, margin < t < 1 - margin, hit triangle k?
  #hit(ox, oy, oz, dx, dy, dz, i, margin) {
    const t = this.t;
    const e1x = t[i + 3] - t[i], e1y = t[i + 4] - t[i + 1], e1z = t[i + 5] - t[i + 2];
    const e2x = t[i + 6] - t[i], e2y = t[i + 7] - t[i + 1], e2z = t[i + 8] - t[i + 2];
    const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det > -1e-9 && det < 1e-9) return false;
    const inv = 1 / det;
    const tx = ox - t[i], ty = oy - t[i + 1], tz = oz - t[i + 2];
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) return false;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) return false;
    const h = (e2x * qx + e2y * qy + e2z * qz) * inv;
    return h > margin && h < 1 - margin;
  }
}
