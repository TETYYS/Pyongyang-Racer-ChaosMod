"""Step 4 helpers: the circuit as a sequence of cross-sections ("stations") measured on the rasters of rasters.py.

Everything here is in Blender world metres (x, y, z up). build.py turns it into game units.
"""
import json

import numpy as np
from scipy import ndimage as ndi


class Rasters:
    def __init__(self, path):
        d = np.load(path)
        self.cls, self.hgt, self.wall = d["cls"], d["hgt"], d["wall"]
        self.x0, self.y0, self.s, self.w, self.h = d["meta"]
        self.w, self.h = int(self.w), int(self.h)

    def px(self, x, y):
        c = ((np.asarray(x) - self.x0) * self.s).astype(int)
        r = ((self.h - 1) - (np.asarray(y) - self.y0) * self.s).astype(int)
        return r, c

    def sample(self, arr, x, y, default=0):
        r, c = self.px(x, y)
        ok = (c >= 0) & (c < self.w) & (r >= 0) & (r < self.h)
        out = np.full(np.shape(r), default, dtype=arr.dtype)
        out[ok] = arr[r[ok], c[ok]]
        return out

    def height(self, x, y):
        """Bilinear ground height in metres."""
        fx = (np.asarray(x) - self.x0) * self.s - 0.5
        fy = (self.h - 1) - (np.asarray(y) - self.y0) * self.s - 0.5
        x0 = np.clip(np.floor(fx).astype(int), 0, self.w - 2)
        y0 = np.clip(np.floor(fy).astype(int), 0, self.h - 2)
        tx = np.clip(fx - x0, 0, 1)
        ty = np.clip(fy - y0, 0, 1)
        a = self.hgt
        return (a[y0, x0] * (1 - tx) * (1 - ty) + a[y0, x0 + 1] * tx * (1 - ty)
                + a[y0 + 1, x0] * (1 - tx) * ty + a[y0 + 1, x0 + 1] * tx * ty)


def resample_closed(pts, step):
    pts = np.asarray(pts, float)
    seg = np.hypot(*np.diff(np.vstack([pts, pts[:1]]), axis=0).T)
    s = np.concatenate([[0], np.cumsum(seg)])
    total = s[-1]
    n = max(int(round(total / step)), 8)
    u = np.arange(n) * total / n
    x = np.interp(u, s, np.append(pts[:, 0], pts[0, 0]))
    y = np.interp(u, s, np.append(pts[:, 1], pts[0, 1]))
    return np.stack([x, y], 1), total / n


def median_wrap(a, size):
    return ndi.median_filter(a, size=size, mode="wrap")


def nan_fill(a, default):
    a = np.array(a, float)
    ok = np.isfinite(a)
    if not ok.any():
        return np.full_like(a, default)
    idx = np.arange(len(a))
    # periodic interpolation across the gaps
    x = np.concatenate([idx[ok] - len(a), idx[ok], idx[ok] + len(a)])
    y = np.tile(a[ok], 3)
    return np.interp(idx, x, y)


class Track:
    """Cross-sections every `step` metres along the closed centre line, driving order."""

    def __init__(self, rasters, centerline_json, step=6.0):
        R = self.R = rasters
        pts = np.array(json.load(open(centerline_json))["pts"])
        self.p, self.step = resample_closed(pts, step)
        n = self.n = len(self.p)
        t = np.roll(self.p, -1, 0) - np.roll(self.p, 1, 0)
        t /= np.hypot(t[:, 0], t[:, 1])[:, None]
        self.t = t
        self.nrm = np.stack([-t[:, 1], t[:, 0]], 1)         # left of the driving direction
        self.s = np.arange(n) * self.step
        self.length = n * self.step
        self.z = R.height(self.p[:, 0], self.p[:, 1])
        # road edge: first painted line seen walking out from the centre
        self.hw = {}
        self.curb = {}
        self.wall = {}
        for side, name in ((1, "L"), (-1, "R")):
            line = self._march(side, lambda x, y: R.sample(R.cls, x, y) == 6, 3.0, 9.5)
            ext = self._extent(side, lambda x, y: np.isin(R.sample(R.cls, x, y), [3, 5, 6, 7]), 12.0)
            hw = np.fmax(nan_fill(line, 5.8), nan_fill(ext, 5.8))
            hw = np.clip(median_wrap(hw, 25) + 0.15, 5.0, 8.5)
            self.hw[name] = ndi.uniform_filter1d(hw, 5, mode="wrap")
            # curb: red/white strip just outside the edge line
            cu = np.zeros(n)
            for k in np.arange(0.0, 3.6, 0.3):
                x = self.p[:, 0] + side * self.nrm[:, 0] * (self.hw[name] + k)
                y = self.p[:, 1] + side * self.nrm[:, 1] * (self.hw[name] + k)
                hit = R.sample(R.cls, x, y) == 4
                cu = np.where(hit, k + 0.3, cu)
            cu = ndi.maximum_filter1d(cu, 5, mode="wrap")
            self.curb[name] = np.where(median_wrap(cu, 7) >= 0.9, np.clip(cu, 1.2, 2.4), 0.0)
            # barrier: first wall pixel beyond the run-off start
            wl = self._march(side, lambda x, y: R.sample(R.wall, x, y) == 1, 3.5, 45.0)
            wl = nan_fill(wl, 26.0)
            wl = ndi.minimum_filter1d(wl, 9, mode="wrap")
            wl = ndi.uniform_filter1d(wl, 15, mode="wrap")
            self.wall[name] = np.clip(wl, self.hw[name] + self.curb[name] + 3.0, 45.0)

    def _march(self, side, pred, lo, hi, step=0.25):
        res = np.full(self.n, np.nan)
        for k in np.arange(lo, hi, step):
            x = self.p[:, 0] + side * self.nrm[:, 0] * k
            y = self.p[:, 1] + side * self.nrm[:, 1] * k
            m = np.isnan(res) & pred(x, y)
            res[m] = k
        return res

    def _extent(self, side, pred, hi, step=0.25, gap=1.0):
        """How far the road surface reaches from the centre line: the last metre of an unbroken run of pred (gaps up to `gap`)."""
        last = np.zeros(self.n)
        alive = np.ones(self.n, bool)
        for k in np.arange(0.0, hi, step):
            x = self.p[:, 0] + side * self.nrm[:, 0] * k
            y = self.p[:, 1] + side * self.nrm[:, 1] * k
            hit = pred(x, y)
            last = np.where(alive & hit, k, last)
            alive &= (k - last) <= gap
        return last

    def at(self, i, lat):
        """World xy of station i at lateral offset lat metres (+ = left)."""
        return self.p[i] + self.nrm[i] * lat

    def edge(self, name):
        return self.hw[name] + self.curb[name]
