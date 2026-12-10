"""Step 3: find the racing circuit's centre line in the rasters of rasters.py.

    python tools/nurburgring/centerline.py <rasters.npz> <out.json> [preview.png]

The racing circuit is the only asphalt with painted edge lines / red-white curbs, so the pixels near those markers
(class 6/7 in the raster) are the circuit. Their skeleton is a graph with a few spurs and the pit lane running parallel;
a handful of hand-placed anchors (anchors.json: pixel positions in the 1 px/m picture, in driving order) pick the loop,
shortest paths on the skeleton join them. The result is smoothed and resampled every 2 m.

out.json: {"pts": [[x, y], ...]} in Blender world metres, closed (last != first), in driving order.
"""
import heapq
import json
import os
import sys

import numpy as np
from scipy import ndimage as ndi
from scipy.spatial import cKDTree
from skimage.morphology import skeletonize

HERE = os.path.dirname(os.path.abspath(__file__))


def skeleton_of_circuit(cls):
    road = np.isin(cls, [3, 4, 5, 6, 7])
    markers = np.isin(cls, [6, 7])
    near = ndi.distance_transform_edt(~markers) / 2.0 <= 8
    t = road & near
    t = ndi.binary_closing(t, iterations=6)
    t = ndi.binary_opening(t, iterations=3)
    return skeletonize(t)


def route(sk, anchors):
    ys, xs = np.nonzero(sk)
    pts = {(int(y), int(x)) for y, x in zip(ys, xs)}
    arr = np.array(sorted(pts))
    tree = cKDTree(arr)
    nb = [(-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1)]

    def snap(px, py):
        _, i = tree.query([py * 2, px * 2])
        return tuple(int(v) for v in arr[i])

    def dijkstra(a, b):
        dist = {a: 0.0}
        prev = {}
        h = [(0.0, a)]
        while h:
            d, u = heapq.heappop(h)
            if u == b:
                break
            if d > dist.get(u, 1e18):
                continue
            for dy, dx in nb:
                v = (u[0] + dy, u[1] + dx)
                if v in pts:
                    nd = d + (1.414 if dy and dx else 1.0)
                    if nd < dist.get(v, 1e18):
                        dist[v] = nd
                        prev[v] = u
                        heapq.heappush(h, (nd, v))
        p = [b]
        while p[-1] != a:
            p.append(prev[p[-1]])
        return p[::-1]

    snapped = [snap(*a) for a in anchors]
    out = []
    for i in range(len(snapped)):
        out += dijkstra(snapped[i], snapped[(i + 1) % len(snapped)])[:-1]
    return out


def smooth_closed(xy, sigma_m, step_m=2.0):
    """Gaussian smoothing along the arc length of a closed polyline, then resampling every step_m metres."""
    xy = np.asarray(xy, float)
    seg = np.hypot(*np.diff(np.vstack([xy, xy[:1]]), axis=0).T)
    s = np.concatenate([[0], np.cumsum(seg)])
    total = s[-1]
    n = int(total / step_m)
    u = np.arange(n) * total / n
    x = np.interp(u, s, np.append(xy[:, 0], xy[0, 0]))
    y = np.interp(u, s, np.append(xy[:, 1], xy[0, 1]))
    k = sigma_m / (total / n)
    x = ndi.gaussian_filter1d(x, k, mode="wrap")
    y = ndi.gaussian_filter1d(y, k, mode="wrap")
    return np.stack([x, y], 1)


def main():
    src, out = sys.argv[1:3]
    d = np.load(src)
    cls = d["cls"]
    X0, Y0, S, W, H = d["meta"]
    H = int(H)
    anchors = json.load(open(os.path.join(HERE, "anchors.json")))
    sk = skeleton_of_circuit(cls)
    r = route(sk, anchors)
    xy = np.array([[X0 + (c + 0.5) / S, Y0 + (H - r_ - 0.5) / S] for r_, c in r])
    pts = smooth_closed(xy, sigma_m=6.0)
    length = float(np.sum(np.hypot(*np.diff(np.vstack([pts, pts[:1]]), axis=0).T)))
    print("lap length %.0f m, %d points" % (length, len(pts)))
    json.dump({"pts": pts.tolist()}, open(out, "w"))
    if len(sys.argv) > 3:
        from PIL import Image
        img = np.zeros((H, int(W), 3), np.uint8)
        img[np.isin(cls, [3, 4, 5, 6, 7])] = (50, 50, 60)
        for x, y in pts:
            c = int((x - X0) * S)
            rr = int((H - 1) - (y - Y0) * S)
            img[max(rr - 1, 0):rr + 2, max(c - 1, 0):c + 2] = (255, 255, 0)
        Image.fromarray(img).resize((int(W) // 2, H // 2), Image.NEAREST).save(sys.argv[3])


if __name__ == "__main__":
    main()
