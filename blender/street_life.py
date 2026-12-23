"""People, parked cars, market stalls, boats and banners around the circuit: models and where they stand.

Models go to public/models/oulu_life.glb; placements are returned for track_meta.json. Uses its own random
stream so that trees and lamps keep their places when this file changes.
"""

import math
import random

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from scipy.ndimage import gaussian_filter
from skimage.measure import marching_cubes

import car_body as cb


def srgb(h):
    return tuple(int(h[i : i + 2], 16) / 255 for i in (1, 3, 5))


# ---------------------------------------------------------------------------------------------------------
# People
# ---------------------------------------------------------------------------------------------------------
# Marker colours: the game dresses every person separately (see StreetLife.ts).
SKIN, COAT, LEGS, HAIR, SHOES = "#ffffff", "#ff00ff", "#00ffff", "#ffff00", "#000000"


def person_parts(pose, slim, hood):
    """List of (a, b, radius a, radius b, width factor, colour)."""
    k = 0.92 if slim else 1.0
    coat, legs, skin, hair = COAT, LEGS, SKIN, HAIR
    out = []
    seated = pose == "sit" or pose == "sitcheer"
    hip = 0.10 if seated else 0.90
    for s in (-1, 1):
        x = 0.088 * s
        if seated:
            out += [((x, 0.02, hip), (x * 1.3, 0.40, hip + 0.02), 0.082, 0.062, 1, legs), ((x * 1.3, 0.41, hip), (x * 1.3, 0.38, hip - 0.40), 0.058, 0.045, 1, legs), ((x * 1.3, 0.38, hip - 0.43), (x * 1.35, 0.52, hip - 0.44), 0.044, 0.036, 1, SHOES)]
        else:
            st = 0.03 * s
            out += [((x, 0, hip), (x * 1.15, st, 0.48), 0.088, 0.060, 1, legs), ((x * 1.15, st, 0.48), (x * 1.2, st - 0.02, 0.09), 0.058, 0.046, 1, legs), ((x * 1.2, st - 0.03, 0.05), (x * 1.35, st + 0.13, 0.04), 0.047, 0.038, 1, SHOES)]
    sh = hip + 0.50
    out.append(((0, 0, hip + 0.02), (0, 0, sh - 0.06), 0.142 * k, 0.136 * k, 1.26, coat))
    out.append(((-0.13 * k, 0, sh - 0.045), (0.13 * k, 0, sh - 0.045), 0.066, 0.066, 1, coat))
    out.append(((0, 0.0, sh + 0.02), (0, 0.01, sh + 0.10), 0.062, 0.052, 1, coat if hood else skin))
    head = sh + 0.215
    out.append(((0, 0.012, head - 0.02), (0, 0.006, head + 0.035), 0.083, 0.090, 0.92, skin))
    out.append(((0, -0.022, head + 0.028), (0, -0.018, head + 0.050), 0.094, 0.090, 0.96, hair))
    for s in (-1, 1):
        a = (0.185 * s * k, 0, sh - 0.03)
        up = pose in ("cheer", "sitcheer") or (pose == "wave" and s > 0)
        if up:
            e, h = (0.31 * s, 0.05, sh + 0.17), (0.24 * s, 0.09, sh + 0.42)
        elif pose == "phone":
            e, h = (0.23 * s, 0.14, sh - 0.24), (0.05 * s, 0.33, sh - 0.02)
        elif pose == "pockets":
            e, h = (0.29 * s, -0.05, sh - 0.27), (0.17 * s, 0.10, sh - 0.44)
        elif seated:
            e, h = (0.25 * s, 0.05, sh - 0.27), (0.11 * s, 0.26, sh - 0.34)
        else:
            e, h = (0.245 * s, 0.0, sh - 0.29), (0.235 * s, 0.06, sh - 0.55)
        out += [(a, e, 0.056 * k, 0.047 * k, 1, coat), (e, h, 0.046 * k, 0.038 * k, 1, coat), (h, tuple(h[i] + (h[i] - e[i]) * 0.26 for i in range(3)), 0.036, 0.032, 1, skin)]
    return out


def capsules(p, parts):
    """Smooth union of tapered capsules, and which part is nearest."""
    f, best, who = None, None, None
    for i, (a, b, ra, rb, w, _) in enumerate(parts):
        s = np.array([1 / w, 1, 1])
        a, b = np.array(a) * s, np.array(b) * s
        q = p * s
        e = b - a
        t = np.clip(((q - a) @ e) / max(e @ e, 1e-9), 0, 1)
        d = np.linalg.norm(q - a - t[..., None] * e, axis=-1) - (ra + (rb - ra) * t)
        if f is None:
            f, best, who = d, d.copy(), np.zeros(d.shape, int)
        else:
            f = cb.smin(f, d, 0.03)
            m = d < best
            best = np.where(m, d, best)
            who = np.where(m, i, who)
    return f, who


def vertex_coloured(name, v, t, colours, mat, normals):
    """colours: one per corner (faces x 3 x 3)."""
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(p) for p in v], [], [tuple(int(i) for i in q) for q in t])
    me.materials.append(mat)
    layer = me.color_attributes.new("Col", "BYTE_COLOR", "CORNER")
    for poly, c in zip(me.polygons, colours):
        poly.use_smooth = True
        for li, k in zip(poly.loop_indices, c):
            layer.data[li].color_srgb = (*k, 1.0)
    me.normals_split_custom_set([tuple(normals[i]) for q in t for i in q])
    return bpy.data.objects.new(name, me)


def build_person(name, mat, target, **kw):
    parts = person_parts(**kw)
    f = lambda p: capsules(p, parts)[0]  # noqa: E731
    lo, hi, cell = np.array([-0.45, -0.25, -0.42]), np.array([0.45, 0.68, 2.05]), 0.027
    n = ((hi - lo) / cell).astype(int) + 1
    grid = np.stack(np.meshgrid(*[lo[k] + np.arange(n[k]) * cell for k in range(3)], indexing="ij"), axis=-1)
    v, t, _, _ = marching_cubes(gaussian_filter(f(grid), 0.4), 0.0, spacing=(cell,) * 3)
    me = bpy.data.meshes.new("p")
    me.from_pydata([tuple(q) for q in v + lo], [], [tuple(int(i) for i in q) for q in t])
    ob = bpy.data.objects.new("p", me)
    bpy.context.scene.collection.objects.link(ob)
    ob.modifiers.new("d", "DECIMATE").ratio = target / len(t)
    ev = ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).to_mesh()
    ev.calc_loop_triangles()
    v = np.array([q.co[:] for q in ev.vertices])
    t = np.array([q.vertices[:] for q in ev.loop_triangles])
    bpy.data.objects.remove(ob)
    c = v[t].mean(axis=1)
    who = capsules(c, parts)[1]
    nrm = cb.gradient(v, e=0.01, f=f)
    fn = np.cross(v[t[:, 1]] - v[t[:, 0]], v[t[:, 2]] - v[t[:, 0]])
    if (fn * nrm[t[:, 0]]).sum() < 0:
        t = t[:, ::-1]
    # Garments keep hard borders; the hairline is blended vertex by vertex.
    col = np.repeat(np.array([srgb(parts[i][5]) for i in who])[:, None, :], 3, axis=1)
    seated = kw["pose"] in ("sit", "sitcheer")
    head = (0.10 if seated else 0.90) + 0.50 + 0.215
    p = v[t]
    line = p[..., 2] - (head + 0.018 + 0.42 * p[..., 1])
    line = np.where(p[..., 1] < -0.045, p[..., 2] - (head - 0.055), line)
    on_head = (p[..., 2] > head - 0.07) & (np.abs(p[..., 0]) < 0.125) & (np.abs(p[..., 1]) < 0.16)
    k = np.clip(line / 0.02 + 0.5, 0, 1)[..., None]
    col = np.where(on_head[..., None], np.array(srgb(SKIN)) * (1 - k) + np.array(srgb(HAIR)) * k, col)
    return vertex_coloured(name, v, t, col, mat, nrm)


PEOPLE = [
    # standing
    dict(pose="cheer", slim=False, hood=True),
    dict(pose="pockets", slim=False, hood=True),
    dict(pose="phone", slim=True, hood=False),
    dict(pose="stand", slim=False, hood=True),
    dict(pose="wave", slim=True, hood=False),
    dict(pose="stand", slim=True, hood=True),
    # seated (origin = seat)
    dict(pose="sit", slim=False, hood=True),
    dict(pose="sitcheer", slim=False, hood=True),
    dict(pose="sit", slim=True, hood=False),
    dict(pose="sit", slim=False, hood=True),
    dict(pose="sitcheer", slim=True, hood=False),
]
STANDING, SEATED = range(0, 6), range(6, 11)


# ---------------------------------------------------------------------------------------------------------
# Parked cars
# ---------------------------------------------------------------------------------------------------------
def everyday_car(name, mats, length, width, height, roof, bonnet, rear_slope, wheel_r=0.325):
    """Hatchback, estate or van from a handful of profile numbers. roof = (front, back) of the flat roof, y forward."""
    L, W = length / 2, width / 2
    wb = length * 0.30
    rf, rb = roof
    belt = bonnet + 0.05
    side = cb.curve([(-L, bonnet + 0.10), (-L * 0.6, belt + 0.03), (0.2 * L, belt), (0.42 * L, bonnet), (0.78 * L, bonnet - 0.07), (0.97 * L, bonnet - 0.20)], 0.05)
    top = cb.curve([(-L - 0.2, belt - 0.5), (rb - rear_slope, belt), (rb, height - 0.05), (rb + 0.35, height), (rf - 0.3, height), (rf, height - 0.045), (0.50 * L, belt - 0.02), (0.65 * L, belt - 0.35)], 0.05)

    def f(p):
        x, y, z = np.abs(p[..., 0]), p[..., 1], p[..., 2]
        flank = x - (W - 0.05 * np.maximum(z - 0.6, 0) - 0.10 * (np.abs(y) / L) ** 4)
        for wy in (-wb, wb):
            flank = flank - 0.012 * np.exp(-(((np.hypot(y - wy, z - wheel_r) - wheel_r - 0.05) / 0.04) ** 2))
        ends = np.abs(y) - (L - 0.16 * x**2 - 0.07 * np.abs(z - 0.5))
        body = cb.smax(cb.smax(flank, ends, 0.22), z - side(y) + 0.05 * x**2, 0.13)
        body = cb.smax(body, 0.20 - z, 0.05)
        lift = np.maximum(z - belt, 0)
        cabin = cb.smax((z - top(y) + 0.07 * x**2) * 0.8, x - (W - 0.075 - 0.36 * lift), 0.10)
        cabin = cb.smax(cabin, belt - 0.15 - z, 0.02)
        return cb.smin(body, cabin, 0.05)

    s = cb.base_shell(0.04, 1500, f, (-0.10, -L - 0.12, 0.08), (W + 0.12, L + 0.12, height + 0.1))
    s.cut(lambda p: p[:, 0], 0, drop=True)
    P = np.array(s.v)
    P[np.abs(P[:, 0]) < 2e-4, 0] = 0.0
    s.v = [tuple(q) for q in P]
    for wy in (-wb, wb):
        s.cut(lambda p, wy=wy: np.hypot(p[:, 1] - wy, p[:, 2] - wheel_r) - wheel_r - 0.045, 0, where=lambda c: c[:, 0] > W * 0.5, drop=True)
    b0, t0 = belt + 0.035, height - 0.115
    # Break up the big flat triangles first, so that windows and seams come out with straight edges.
    for z in (b0 - 0.02, (b0 + t0) / 2, t0 + 0.02):
        s.cut(lambda p, z=z: p[:, 2] - z, 0)
    for y in np.arange(-L + 0.25, L - 0.2, 0.35):
        s.cut(lambda p, y=y: p[:, 1] - y, 0)
    fr = lambda z: rf + (0.50 * L - rf) * (height - z) / (height - belt)  # noqa: E731
    bk = lambda z: rb - rear_slope * (height - z) / (height - belt)  # noqa: E731
    glass = [(fr(b0) - 0.20, b0), (fr(t0) - 0.13, t0), (bk(t0) + 0.15, t0), (bk(b0) + 0.24, b0)]
    upper = lambda c: (c[:, 0] > W * 0.55) & (c[:, 2] > belt - 0.06)  # noqa: E731
    s.cut(lambda p: cb.poly_sdf(glass, p[:, 1], p[:, 2], 0.03), 1, where=upper)
    for yb in (rf - 0.62, bk(b0) + 0.95):
        if yb > bk(t0) + 0.5:
            s.seam(lambda p, yb=yb: p[:, 1] - yb, 0.032, 0, upper, only=(1,))
    # Door gaps, bonnet and tailgate seams, and a black sill strip.
    door = lambda c: (c[:, 0] > W * 0.8) & (c[:, 2] > 0.30) & (c[:, 2] < belt + 0.03)  # noqa: E731
    for yb in (rf + 0.42, rf - 0.62, max(rf - 1.55, -wb + 0.30)):
        s.seam(lambda p, yb=yb: p[:, 1] - yb, 0.006, 1, door)
    s.seam(lambda p: p[:, 1] - 0.54 * L, 0.006, 1, lambda c: (c[:, 2] > bonnet - 0.25) & (np.abs(c[:, 1] - 0.54 * L) < 0.4) & (c[:, 0] < W - 0.12))
    s.seam(lambda p: p[:, 0] - W + 0.13, 0.006, 1, lambda c: (c[:, 1] > 0.54 * L) & (c[:, 1] < 0.86 * L) & (c[:, 2] > bonnet - 0.3))
    s.cut(lambda p: p[:, 2] - 0.33, 1, where=lambda c: (c[:, 0] > W * 0.5) & (np.abs(c[:, 1]) < wb - wheel_r))
    s.cut(lambda p: np.abs(p[:, 2] - 0.47) - 0.022, 1, where=lambda c: (c[:, 0] > W * 0.8) & (np.abs(c[:, 1]) < wb - wheel_r - 0.05))
    w2 = W - 0.22
    s.cut(lambda p: np.maximum(np.maximum(np.abs(p[:, 0]) - w2 + 0.45 * (p[:, 2] - belt), belt + 0.03 - p[:, 2]), p[:, 2] - height + 0.075), 1, where=lambda c: (c[:, 1] > rf - 0.03) & (c[:, 2] > belt - 0.05) & (c[:, 0] < W * 0.9))
    s.cut(lambda p: np.maximum(np.maximum(np.abs(p[:, 0]) - w2 + 0.40 * (p[:, 2] - belt), belt + 0.05 - p[:, 2]), p[:, 2] - height + 0.13), 1, where=lambda c: (c[:, 1] < rb + 0.03) & (c[:, 2] > belt - 0.05) & (c[:, 0] < W * 0.9))
    s.cut(lambda p: cb.poly_sdf([(W * 0.62, bonnet - 0.17), (W * 1.1, bonnet - 0.10), (W * 1.1, bonnet + 0.06), (W * 0.70, bonnet + 0.02)], p[:, 0], p[:, 2], 0.01), 2, where=lambda c: c[:, 1] < -L * 0.86)
    s.cut(lambda p: cb.poly_sdf([(W * 0.55, bonnet - 0.30), (W * 1.1, bonnet - 0.27), (W * 1.1, bonnet - 0.12), (W * 0.62, bonnet - 0.18)], p[:, 0], p[:, 2], 0.01), 3, where=lambda c: c[:, 1] > L * 0.80)
    s.cut(lambda p: np.maximum(np.abs(p[:, 2] - 0.40) - 0.07, np.abs(p[:, 0]) - W * 0.62), 1, where=lambda c: c[:, 1] > L * 0.85)
    s.cut(lambda p: p[:, 2] - 0.27, 1)
    ob = cb.to_object(s, name, {0: 0, 1: 1, 2: 2, 3: 3}, mats, {0, 1, 2, 3}, f=f)
    k = cb.Parts()
    for wy in (-wb, wb):
        for sg in (-1, 1):
            ring = lambda r, x: [(sg * x, wy + r * math.cos(a), wheel_r + r * math.sin(a)) for a in np.linspace(0, math.tau, 20, endpoint=False)]  # noqa: E731
            k.grid([ring(wheel_r - 0.02, W - 0.24), ring(wheel_r, W - 0.21), ring(wheel_r, W - 0.05), ring(wheel_r - 0.03, W - 0.022), ring(wheel_r * 0.66, W - 0.03)], 1, closed=True)
            for sp in range(5):
                a = math.tau * sp / 5
                d = np.array([0, math.cos(a), math.sin(a)])
                q = np.array([0, -math.sin(a), math.cos(a)])
                c = np.array([sg * (W - 0.045), wy, wheel_r])
                k.grid([[tuple(c + d * r + q * h + np.array([sg * o, 0, 0])) for h, o in ((-w, 0), (0, 0.012), (w, 0))] for r, w in ((0.02, 0.05), (wheel_r * 0.66, 0.035))], 4)
        k.grid([[(x, wy - wheel_r - 0.05, 0.22), (x, wy - wheel_r * 0.7, 0.62), (x, wy + wheel_r * 0.7, 0.62), (x, wy + wheel_r + 0.05, 0.22)] for x in (-W + 0.1, W - 0.1)], 1)
    for sg in (-1, 1):
        k.box((sg * (W + 0.07), fr(b0) - 0.30, belt + 0.10), (0.16, 0.09, 0.12), 0)
    for y in (-L - 0.005, L + 0.005):
        k.box((0, y, bonnet - 0.22 if y < 0 else 0.40), (0.50, 0.02, 0.11), 3)
    for yb in (rf - 0.45, max(rf - 1.38, -wb + 0.45)):
        for sg in (-1, 1):
            k.box((sg * (W - 0.012), yb, belt - 0.10), (0.03, 0.17, 0.025), 1)
    parts = k.finish(name + "_parts", mats)
    bpy.ops.object.select_all(action="DESELECT")
    parts.select_set(True)
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.join()
    return ob


# ---------------------------------------------------------------------------------------------------------
# Stalls, boats, benches, banners
# ---------------------------------------------------------------------------------------------------------
def build_stall(name, mats, goods_seed):
    """Market tent, 3.2 x 3.0 m. mats: canvas, steel/wood, goods (vertex colour ignored), cloth."""
    k = cb.Parts()
    w, d, h, top = 1.6, 1.5, 2.15, 2.95
    for x in (-w, w):
        for y in (-d, d):
            k.tube([(x, y, 0), (x, y, h)], 0.024, 1, segs=6)
    ov = 0.18
    n = 9
    for sg in (-1, 1):
        rows = []
        for t in np.linspace(0, 1, 5):
            sag = -0.07 * math.sin(math.pi * t)
            rows.append([(x, sg * (d + ov) * (1 - t), h - 0.05 + (top - h + 0.05) * t + sag - 0.03 * math.sin(math.pi * (i / (n - 1)))) for i, x in enumerate(np.linspace(-w - ov, w + ov, n))])
        k.grid(rows, 0)
        k.grid([[(x, sg * (d + ov), h - 0.05) for x in np.linspace(-w - ov, w + ov, 25)], [(x, sg * (d + ov + 0.02), h - 0.30 - 0.05 * abs(math.sin(i * math.pi / 2.0))) for i, x in enumerate(np.linspace(-w - ov, w + ov, 25))]], 0)
    for x in (-w - ov, w + ov):
        k.grid([[(x, -d - ov, h - 0.05), (x, 0, h - 0.05), (x, d + ov, h - 0.05)], [(x, -d * 0.02, top), (x, 0, top), (x, d * 0.02, top)]], 0)
    rng = random.Random(goods_seed)
    for y, z in ((0.95, 0.86), (0.35, 1.05)):
        k.box((0, y, z - 0.03), (2.9, 0.62, 0.05), 1)
        if y > 0.5:
            k.grid([[(-1.46, y + 0.32, z), (1.46, y + 0.32, z)], [(-1.46, y + 0.34, 0.08), (1.46, y + 0.34, 0.08)]], 3)
        for i in range(7):
            gx = -1.25 + i * 0.41
            k.box((gx, y, z + 0.06), (0.36, 0.50, 0.12), 1)
            for _ in range(5):
                k.tube([(gx + rng.uniform(-0.12, 0.12), y + rng.uniform(-0.18, 0.18), z + 0.10), (gx + rng.uniform(-0.12, 0.12), y + rng.uniform(-0.18, 0.18), z + 0.19)], [0.055, 0.045], 2, segs=5)
    return k.finish(name, mats)


def hull(k, length, beam, depth, mat, deck_mat, free=0.55):
    rows = []
    for t in np.linspace(0, 1, 13):
        y = -length / 2 + length * t
        b = beam / 2 * (1 - max(0.0, (t - 0.45) / 0.55) ** 2.2) * (0.86 + 0.14 * min(1, t / 0.3))
        sheer = free + 0.28 * max(0.0, t - 0.3) ** 1.6
        keel = -depth * (1 - max(0, (t - 0.65) / 0.35) ** 2)
        rows.append([(-b, y, sheer), (-b * 0.94, y, sheer * 0.45), (-b * 0.75, y, 0.0), (0, y, keel), (b * 0.75, y, 0.0), (b * 0.94, y, sheer * 0.45), (b, y, sheer)])
    k.grid(rows, mat)
    k.grid([rows[0], [(0, -length / 2, 0.1)] * 7], mat)
    k.grid([[r[0], (0, r[0][1], r[0][2] - 0.10), r[-1]] for r in rows], deck_mat)
    for sg in (0, -1):
        k.tube([r[sg] for r in rows], 0.03, deck_mat, segs=5)


def build_motorboat(mats):
    k = cb.Parts()
    hull(k, 6.2, 2.2, 0.35, 0, 1)
    k.box((0, 0.3, 0.95), (1.35, 1.7, 0.75), 0)
    k.grid([[(x, 1.15, 1.30), (x * 0.85, 0.75, 1.75)] for x in np.linspace(-0.68, 0.68, 5)], 2)
    k.box((0, 0.05, 1.76), (1.3, 1.6, 0.06), 0)
    k.box((0, -3.2, 0.55), (0.36, 0.42, 0.95), 2)
    return k.finish("Life_Boat0", mats)


def build_sailboat(mats):
    k = cb.Parts()
    hull(k, 8.6, 2.7, 0.5, 0, 1, free=0.75)
    rows = []
    for t in np.linspace(0, 1, 6):
        w, h = 0.75 - 0.35 * t, 0.42 * math.sin(math.pi * min(1, 0.25 + 0.72 * t))
        rows.append([(-w, -0.9 + 3.0 * t, 0.72), (-w * 0.9, -0.9 + 3.0 * t, 0.75 + h), (w * 0.9, -0.9 + 3.0 * t, 0.75 + h), (w, -0.9 + 3.0 * t, 0.72)])
    k.grid(rows, 0, cap=True)
    k.tube([(0, 0.9, 0.8), (0, 0.9, 10.6)], [0.065, 0.045], 3, segs=8)
    k.tube([(0, 0.85, 1.85), (0, -2.9, 1.75)], 0.045, 3, segs=6)
    k.tube([(0, 0.75, 2.02), (0, -1.2, 2.0), (0, -2.8, 1.92)], [0.13, 0.12, 0.05], 2, segs=8)
    k.tube([(-0.95, 0.85, 6.0), (0.95, 0.85, 6.0)], 0.02, 3, segs=5)
    for a, b in (((0, 0.9, 10.5), (0, 4.2, 1.05)), ((0, 0.9, 10.5), (0, -4.2, 0.8)), ((0, 0.9, 10.5), (0.95, 0.85, 6.0)), ((0.95, 0.85, 6.0), (1.25, 0.8, 0.8)), ((0, 0.9, 10.5), (-0.95, 0.85, 6.0)), ((-0.95, 0.85, 6.0), (-1.25, 0.8, 0.8))):
        k.tube([a, b], 0.012, 3, segs=4)
    return k.finish("Life_Boat1", mats)


def build_bench(mats):
    k = cb.Parts()
    for i in range(4):
        k.box((0, -0.18 + i * 0.115, 0.45), (1.8, 0.095, 0.035), 0)
    for i in range(3):
        k.box((0, -0.265 - i * 0.03, 0.60 + i * 0.12), (1.8, 0.030, 0.095), 0, cb.rot_x(math.radians(-14)))
    for x in (-0.75, 0.75):
        k.tube([(x, 0.18, 0.0), (x, 0.18, 0.42), (x, -0.20, 0.42), (x, -0.32, 0.90)], 0.022, 1, segs=6)
        k.tube([(x, -0.20, 0.42), (x, -0.24, 0.0)], 0.022, 1, segs=6)
    return k.finish("Life_Bench", mats)


def build_banner(mats):
    """Feather banner, 3.6 m."""
    k = cb.Parts()
    k.tube([(0, 0, 0), (0, 0, 2.6), (0.10, 0, 3.25), (0.35, 0, 3.62), (0.62, 0, 3.66)], [0.022, 0.018, 0.014, 0.011, 0.008], 1, segs=6)
    k.box((0, 0, 0.03), (0.55, 0.55, 0.06), 1)
    rows = []
    for t in np.linspace(0, 1, 13):
        z = 0.75 + 2.85 * t
        x0 = 0.03 + 0.42 * max(0, (z - 2.75) / 0.85) ** 2
        x1 = 0.72 if t < 0.9 else 0.72 - 0.12 * (t - 0.9) / 0.1
        rows.append([(x0 + (x1 - x0) * u, 0, z) for u in np.linspace(0, 1, 5)])
    vs = [[k.bm.verts.new(p) for p in r] for r in rows]
    for i in range(12):
        for j in range(4):
            f = k.bm.faces.new((vs[i][j], vs[i][j + 1], vs[i + 1][j + 1], vs[i + 1][j]))
            f.material_index = 0
            for lp, (a, b) in zip(f.loops, ((i, j), (i, j + 1), (i + 1, j + 1), (i + 1, j))):
                lp[k.uv].uv = (b / 4, a / 12)
    return k.finish("Life_Banner", mats)


def build_models(col, make_mat):
    people = make_mat("Mat_People", (1, 1, 1), roughness=0.85)
    paint = make_mat("Mat_ParkedPaint", (0.8, 0.8, 0.8), roughness=0.28)
    dark = make_mat("Mat_ParkedDark", (0.015, 0.017, 0.02), roughness=0.12)
    red = make_mat("Mat_ParkedRed", (0.32, 0.01, 0.01), roughness=0.2)
    lamp = make_mat("Mat_ParkedLamp", (0.62, 0.63, 0.65), roughness=0.25, metallic=0.4)
    rim = make_mat("Mat_ParkedRim", (0.20, 0.205, 0.21), roughness=0.42, metallic=0.6)
    steel = make_mat("Mat_LifeSteel", (0.30, 0.31, 0.32), roughness=0.5, metallic=0.5)
    wood = make_mat("Mat_LifeWood", (0.30, 0.19, 0.11), roughness=0.75)
    goods = make_mat("Mat_LifeGoods", (0.55, 0.22, 0.07), roughness=0.7)
    cloth = make_mat("Mat_LifeCloth", (0.60, 0.55, 0.44), roughness=0.9)
    hull_m = make_mat("Mat_BoatHull", (0.78, 0.77, 0.74), roughness=0.35)
    deck = make_mat("Mat_BoatDeck", (0.36, 0.24, 0.14), roughness=0.6)
    boat_dark = make_mat("Mat_BoatDark", (0.05, 0.08, 0.14), roughness=0.4)
    banner = make_mat("Mat_LifeBanner", (0.6, 0.1, 0.08), roughness=0.8)
    canvases = [make_mat(f"Mat_Canvas{i}", c, roughness=0.88) for i, c in enumerate([(0.74, 0.71, 0.64), (0.68, 0.17, 0.05), (0.10, 0.20, 0.34), (0.62, 0.42, 0.10)])]
    out = [build_person(f"Life_Person{i}", people, 640, **kw) for i, kw in enumerate(PEOPLE)]
    cars = [paint, dark, red, lamp, rim]
    out.append(everyday_car("Life_Car0", cars, 4.05, 1.76, 1.46, (0.30, -1.35), 0.92, 0.42))
    out.append(everyday_car("Life_Car1", cars, 4.70, 1.83, 1.47, (0.38, -1.75), 0.93, 0.35))
    out.append(everyday_car("Life_Car2", cars, 4.60, 1.81, 1.43, (0.32, -0.95), 0.91, 0.75))
    out.append(everyday_car("Life_Car3", cars, 4.90, 1.92, 1.95, (0.95, -2.15), 1.08, 0.12, 0.34))
    out += [build_stall(f"Life_Stall{i}", [m, wood, goods, cloth], 40 + i) for i, m in enumerate(canvases)]
    out += [build_motorboat([hull_m, deck, boat_dark]), build_sailboat([hull_m, deck, boat_dark, steel])]
    out += [build_bench([wood, steel]), build_banner([banner, steel])]
    line = make_mat("Mat_BayLine", (0.62, 0.61, 0.58), roughness=0.7)
    cabinet = make_mat("Mat_LifeCabinet", (0.17, 0.20, 0.19), roughness=0.55)
    sign = make_mat("Mat_LifeSign", (0.02, 0.10, 0.42), roughness=0.4)
    rubber = make_mat("Mat_LifeRubber", (0.02, 0.02, 0.022), roughness=0.7)
    white = make_mat("Mat_LifeWhite", (0.8, 0.8, 0.8), roughness=0.5)
    out += [build_bay(line)] + build_clutter([cabinet, sign, steel, rubber, white])
    for ob in out:
        for c in list(ob.users_collection):
            c.objects.unlink(ob)
        col.objects.link(ob)
    return out


def build_bay(mat):
    k = cb.Parts()
    for y in (-3.05,):
        k.box((0.05, y, 0.03), (2.1, 0.10, 0.004), 0)
    k.box((-1.0, -2.7, 0.03), (0.10, 0.7, 0.004), 0)
    k.box((-1.0, 2.7, 0.03), (0.10, 0.7, 0.004), 0)
    return k.finish("Life_Bay", [mat])


def build_clutter(mats):
    """0 electrical cabinet, 1 parking sign, 2 litter bin, 3 bicycles in a rack. mats: grey, blue, steel, rubber"""
    a = cb.Parts()
    a.box((0, 0, 0.06), (1.12, 0.42, 0.12), 2)
    a.box((0, 0, 0.66), (1.06, 0.36, 1.12), 0)
    a.box((0, 0, 1.24), (1.12, 0.42, 0.05), 0)
    a.box((0, 0.183, 0.66), (0.012, 0.004, 1.06), 3)
    a.box((0.07, 0.19, 0.70), (0.03, 0.02, 0.14), 3)
    b = cb.Parts()
    b.tube([(0, 0, 0), (0, 0, 2.75)], 0.030, 2, segs=8)
    b.box((0, 0.036, 2.42), (0.60, 0.016, 0.60), 2)
    b.box((0, 0.046, 2.42), (0.55, 0.008, 0.55), 1)
    for c, q in (((0.075, 0.052, 2.42), (0.065, 0.006, 0.36)), ((-0.02, 0.052, 2.57), (0.14, 0.006, 0.06)), ((-0.02, 0.052, 2.42), (0.14, 0.006, 0.06)), ((-0.10, 0.052, 2.495), (0.06, 0.006, 0.21))):
        b.box(c, q, 4)
    c = cb.Parts()
    c.tube([(0, 0, 0.12), (0, 0, 0.82), (0, 0, 0.90)], [0.20, 0.23, 0.17], 0, segs=14)
    c.tube([(0, 0, 0), (0, 0, 0.14)], 0.05, 2, segs=8)
    c.box((0, 0.21, 0.74), (0.22, 0.05, 0.09), 3)
    d = cb.Parts()
    for x in (-0.9, -0.3, 0.3, 0.9):
        d.tube([(x, -0.35, 0), (x, -0.35, 0.72), (x, 0.35, 0.72), (x, 0.35, 0)], 0.018, 2, segs=6)
    for x, col, lean in ((-0.80, 1, 0.05), (-0.18, 3, -0.06), (0.98, 0, 0.05)):
        at = lambda y, z: (x + lean * z, y, z)  # noqa: E731
        for wy in (-0.52, 0.52):
            ring = [at(wy + 0.335 * math.cos(t), 0.345 + 0.335 * math.sin(t)) for t in np.linspace(0, math.tau, 19)]
            d.tube(ring, 0.016, 3, segs=5, cap=False)
            for t in np.linspace(0, math.pi, 5)[:-1]:
                d.tube([at(wy - 0.33 * math.cos(t), 0.345 - 0.33 * math.sin(t)), at(wy + 0.33 * math.cos(t), 0.345 + 0.33 * math.sin(t))], 0.0025, 2, segs=3)
        for path in ([(-0.52, 0.345), (-0.08, 0.30), (0.36, 0.82), (-0.18, 0.80), (-0.08, 0.30)], [(-0.52, 0.345), (-0.18, 0.80), (-0.22, 0.95)], [(0.52, 0.345), (0.36, 0.82), (0.33, 0.98)]):
            d.tube([at(*q) for q in path], 0.014, col, segs=5)
        d.box(at(-0.23, 0.97), (0.13, 0.25, 0.05), 3)
        d.box(at(0.34, 1.0), (0.54, 0.03, 0.03), 3)
    return [k.finish(f"Life_Clutter{i}", mats) for i, k in enumerate((a, b, c, d))]


# ---------------------------------------------------------------------------------------------------------
# Placement
# ---------------------------------------------------------------------------------------------------------
def place(frames, rings, trees, lamps, parks, b2t, ground_z, track_dist, inland, point_in_poly, quay_distance):
    rng = random.Random(710)
    n = len(frames)
    life = {"people": [], "cars": [], "stalls": [], "boats": [], "benches": [], "banners": [], "bays": [], "clutter": []}
    taken = [(t["pos"][0], -t["pos"][2], 1.1) for t in trees] + [(l["pos"][0], -l["pos"][2], 0.7) for l in lamps]
    boxes = [(min(p[0] for p in r) - 1, max(p[0] for p in r) + 1, min(p[1] for p in r) - 1, max(p[1] for p in r) + 1, r) for r in rings]

    def near_wall(x, y, r):
        for x0, x1, y0, y1, ring in boxes:
            if x0 - r < x < x1 + r and y0 - r < y < y1 + r:
                if point_in_poly(x, y, ring):
                    return True
                for i in range(len(ring)):
                    (ax, ay), (bx, by) = ring[i], ring[(i + 1) % len(ring)]
                    ex, ey = bx - ax, by - ay
                    t = max(0, min(1, ((x - ax) * ex + (y - ay) * ey) / max(ex * ex + ey * ey, 1e-9)))
                    if math.hypot(x - ax - ex * t, y - ay - ey * t) < r:
                        return True
        return False

    def free(x, y, r, pad=0.0):
        return not near_wall(x, y, r + pad) and all(math.hypot(x - a, y - b) > r + c for a, b, c in taken)

    def in_park(x, y):
        for (px, py), (sx, sy), ang in parks:
            c, s = math.cos(-ang), math.sin(-ang)
            u, v = (x - px) * c - (y - py) * s, (x - px) * s + (y - py) * c
            if abs(u) < sx / 2 + 1 and abs(v) < sy / 2 + 1:
                return True
        return False

    def put(key, x, y, z, dx, dy, kind=0, scale=1.0, **extra):
        life[key].append({"pos": b2t(x, y, z), "yaw": round(math.atan2(-dx, dy), 3), "scale": round(scale, 3), "kind": kind, **extra})

    # Grandstand (see the seating rows in build_track).
    f = frames[12]
    for tier in range(5):
        for s in range(46):
            if rng.random() > 0.80 - 0.05 * tier:
                continue
            p = f["pos"] + f["right"] * (11.6 + 0.26 + tier * 0.85) + f["tang"] * (-12.4 + s * 0.55 + rng.uniform(-0.08, 0.08))
            put("people", p.x, p.y, f["pos"].z + 0.78 + tier * 0.54 + 0.13, -f["right"].x + rng.uniform(-0.3, 0.3), -f["right"].y + rng.uniform(-0.3, 0.3), rng.choice(SEATED), rng.uniform(0.92, 1.03))

    # Standing behind the barriers: thick at the start and the outside of the bends, thinner elsewhere.
    for i in range(n):
        fr = frames[i]
        curv = sum(frames[(i + k) % n]["curv"] for k in range(-3, 4)) / 7
        for side in (-1, 1):
            want = 0.0
            if i > n - 14 or i < 26:
                want = 0.9
            elif abs(curv) > 0.012 and side == (1 if curv > 0 else -1):
                want = 1.5
            elif rng.random() < 0.075:
                want = rng.uniform(3, 7)  # friends watching together
            count = int(want + rng.random())
            middle, spread = (rng.uniform(-1, 1), 1.5) if want >= 3 else (0, 2.1)
            for _ in range(count):
                lat = rng.uniform(7.75, 8.35) if rng.random() < 0.7 else rng.uniform(8.6, 9.6)
                p = fr["pos"] + fr["right"] * (side * lat) + fr["tang"] * (middle + rng.uniform(-spread, spread))
                if side > 0 and 8 <= i <= 16 and lat > 8.4:
                    continue
                if track_dist(p.x, p.y) < 7.55 or not free(p.x, p.y, 0.32):
                    continue
                z = fr["pos"].z + 0.165 if lat < 8.4 else ground_z(p.x, p.y, fr["pos"].z - 0.24)
                child = rng.random() < 0.16
                look = -side
                put("people", p.x, p.y, z, look * fr["right"].x + rng.uniform(-0.4, 0.4), look * fr["right"].y + rng.uniform(-0.4, 0.4), rng.choice(STANDING), rng.uniform(0.62, 0.76) if child else rng.uniform(0.92, 1.06))
                taken.append((p.x, p.y, 0.32))

    # Market square: stalls in two rows with shoppers between them.
    sd, ss = Vector((0.5345, 0.8452)), Vector((-0.8452, 0.5345))
    ref = Vector((-340.0, 0.0)) + ss * 11.5
    for row, d_in in enumerate((3.5, 10.5, 17.0)):
        for k in range(30):
            q = Vector((-340.0, 0.0)) + sd * (-62 + k * 6.2) - ss * d_in
            if len(life["stalls"]) > 15:
                break
            if track_dist(q.x, q.y) < 11.5 or not free(q.x, q.y, 2.2) or math.hypot(q.x + 315.1, q.y - 5.6) < 7 or math.hypot(q.x + 343.3, q.y + 13.7) < 32 or math.hypot(q.x + 292.0, q.y - 58.0) < 24 or math.hypot(q.x + 307, q.y - 34) < 18:
                continue
            face = -ss if row != 1 else ss
            put("stalls", q.x, q.y, ground_z(q.x, q.y, 1.5), face.x, face.y, rng.choice((0, 0, 1, 1, 2, 3)))
            taken.append((q.x, q.y, 2.3))
    for cx, cy, rx, ry, count in ((-318.0, 18.0, 13.0, 40.0, 46), (-47.0, -122.6, 17.0, 17.0, 34), (171.0, 174.0, 11.0, 9.0, 10), (14.5, 54.5, 18.0, 9.0, 10)):
        for _ in range(count):
            a, r = rng.uniform(0, math.tau), math.sqrt(rng.random())
            u, v = r * rx * math.cos(a), r * ry * math.sin(a)
            x, y = (cx + u * 0.845 + v * 0.5345, cy - u * 0.5345 + v * 0.8452)
            if track_dist(x, y) < 10 or not free(x, y, 0.4, 0.3) or math.hypot(x + 315.1, y - 5.6) < 3 or math.hypot(x + 343.3, y + 13.7) < 30 or math.hypot(x + 47, y + 122.6) < 3.5 or math.hypot(x + 292.0, y - 58.0) < 22 or math.hypot(x + 307, y - 34) < 16 or math.hypot(x - 14.1, y - 55.7) < 15:
                continue
            put("people", x, y, ground_z(x, y, 1.5), rng.uniform(-1, 1), rng.uniform(-1, 1), rng.choice(STANDING), rng.uniform(0.92, 1.05))
            taken.append((x, y, 0.4))

    # Cars parked along the streets behind the barriers.
    for i in range(0, n):
        fr = frames[i]
        for side in (-1, 1):
            if side > 0 and 4 <= i <= 21:
                continue
            lat = 12.2
            p = fr["pos"] + fr["right"] * (side * lat)
            ends = [p + fr["tang"] * s for s in (-1.9, 0.0, 1.9)]
            if any(not inland(e.x, e.y) or quay_distance(e.x, e.y) < 34 or in_park(e.x, e.y) or track_dist(e.x, e.y) < 10.8 or not free(e.x, e.y, 1.15) for e in ends):
                continue
            way = fr["tang"] * side
            put("bays", p.x, p.y, ground_z(p.x, p.y, fr["pos"].z - 0.24), way.x, way.y)
            if rng.random() > 0.55:
                continue
            kind = rng.choice((0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3))
            put("cars", p.x, p.y, ground_z(p.x, p.y, fr["pos"].z - 0.24), way.x + rng.uniform(-0.02, 0.02), way.y + rng.uniform(-0.02, 0.02), kind, 1.0, tone=rng.randrange(9))
            taken += [(e.x, e.y, 1.25) for e in ends]

    # Street furniture on the edge of the pavement.
    for i in range(1, n, 3):
        fr = frames[i]
        for side in (-1, 1):
            if rng.random() > 0.5 or (side > 0 and 4 <= i <= 21):
                continue
            p = fr["pos"] + fr["right"] * (side * 10.0) + fr["tang"] * rng.uniform(-1, 1)
            if not inland(p.x, p.y) or quay_distance(p.x, p.y) < 30 or track_dist(p.x, p.y) < 9.6 or in_park(p.x, p.y) or not free(p.x, p.y, 0.9):
                continue
            put("clutter", p.x, p.y, ground_z(p.x, p.y, fr["pos"].z - 0.24), -side * fr["right"].x, -side * fr["right"].y, rng.choice((0, 1, 1, 2, 2, 3, 3)))
            taken.append((p.x, p.y, 0.9))

    # Boats along the pier and at anchor in the sound.
    for k in range(13):
        q = ref + sd * (-16 + k * 9.0 + rng.uniform(-0.8, 0.8)) + ss * 11.1
        if rng.random() < 0.8:
            sg = rng.choice((-1, 1))
            big = rng.random() < 0.45
            q += ss * (0.6 if big else 0.2)
            put("boats", q.x, q.y, 0.0, sd.x * sg, sd.y * sg, 1 if big else 0, rng.uniform(0.92, 1.08))
    for x, y, a in ((-452, 96, 0.4), (-478, 142, 0.9), (-436, 40, 0.6), (-505, 60, 0.2), (-470, -40, 1.0)):
        put("boats", x, y, 0.0, math.cos(a), math.sin(a), 1, rng.uniform(0.95, 1.15))

    for k in range(17):
        q = ref + sd * (-70 + k * 17.0) - ss * 4.6
        if free(q.x, q.y, 1.0) and math.hypot(q.x + 343.3, q.y + 13.7) > 20:
            put("benches", q.x, q.y, 1.485, ss.x, ss.y)
    for i in list(range(n - 12, n, 4)) + list(range(2, 26, 4)) + [97, 101, 165, 169, 285, 289, 345, 349]:
        fr = frames[i % n]
        side = -1 if i % 8 else 1
        p = fr["pos"] + fr["right"] * (side * 8.15)
        if free(p.x, p.y, 0.3):
            put("banners", p.x, p.y, fr["pos"].z + 0.165, fr["tang"].x * -side, fr["tang"].y * -side, rng.randrange(4))
    print("[Life] " + ", ".join(f"{k}: {len(v)}" for k, v in life.items()))
    return life
