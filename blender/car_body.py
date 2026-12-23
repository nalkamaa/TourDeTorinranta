"""Sculpted body shell for the 911 GT3.

The shape is one smooth function F(x, y, z) (negative inside the car) put together from side, plan and
cross-section profiles, rounded into each other. The surface is meshed from it, and every panel edge, window,
lamp and vent is cut along its own outline, so edges are crisp and highlights run unbroken across panels
(the normals come straight from F).

Blender axes: +Y forward, +Z up, x >= 0 is the car's right half; the left half is mirrored.
Needs numpy, scipy and scikit-image besides bpy.
"""

import math

import bmesh
import bpy
import numpy as np
from scipy.interpolate import PchipInterpolator
from scipy.ndimage import gaussian_filter1d
from skimage.measure import marching_cubes

WHEEL_Y = 1.23
WHEEL_Z = 0.34
ARCH_F, ARCH_R = 0.368, 0.374


def curve(knots, sigma=0.05):
    """Smooth curve through (position, value) knots."""
    k = sorted(knots)
    x = np.array([a for a, _ in k])
    v = np.array([b for _, b in k])
    grid = np.linspace(x[0] - 0.3, x[-1] + 0.3, 1400)
    y = PchipInterpolator(x, v, extrapolate=False)(np.clip(grid, x[0], x[-1]))
    lo, hi = (v[1] - v[0]) / (x[1] - x[0]), (v[-1] - v[-2]) / (x[-1] - x[-2])
    y = np.where(grid < x[0], v[0] + lo * (grid - x[0]), np.where(grid > x[-1], v[-1] + hi * (grid - x[-1]), y))
    if sigma > 0:
        y = gaussian_filter1d(y, sigma / (grid[1] - grid[0]))
    return lambda q: np.interp(q, grid, y)


def smax(a, b, r):
    h = np.maximum(r - np.abs(a - b), 0.0) / r
    return np.maximum(a, b) + h * h * h * r / 6.0


def smin(a, b, r):
    return -smax(-a, -b, r)


def sstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)


# --- Profiles (metres) -------------------------------------------------------------------------------------
HOOD_Z = curve([(-2.40, 0.945), (-2.22, 0.930), (-2.10, 0.908), (-1.95, 0.893), (-1.60, 0.915), (-0.9, 0.93), (0.4, 0.93), (0.85, 0.900), (1.23, 0.842), (1.60, 0.768), (1.90, 0.690), (2.08, 0.628), (2.25, 0.555)], 0.035)
CREST_Z = curve([(-2.40, 0.885), (-2.15, 0.890), (-1.95, 0.905), (-1.60, 0.935), (-1.25, 0.955), (-0.85, 0.945), (-0.4, 0.925), (0.2, 0.912), (0.8, 0.905), (1.23, 0.902), (1.50, 0.878), (1.72, 0.825), (1.90, 0.745), (2.05, 0.655), (2.25, 0.51)], 0.05)
CREST_X = curve([(-2.35, 0.66), (-1.9, 0.72), (-1.25, 0.77), (-0.5, 0.775), (0.3, 0.765), (0.9, 0.735), (1.4, 0.70), (1.8, 0.665), (2.2, 0.62)])
WIDTH = curve([(-2.40, 0.858), (-2.1, 0.893), (-1.75, 0.918), (-1.35, 0.930), (-1.05, 0.925), (-0.65, 0.898), (-0.25, 0.882), (0.25, 0.880), (0.7, 0.896), (1.1, 0.918), (1.4, 0.920), (1.7, 0.905), (2.0, 0.880), (2.3, 0.85)], 0.08)
ROOF_Z = curve([(-2.1, 0.80), (-1.85, 0.880), (-1.6, 0.965), (-1.35, 1.050), (-1.1, 1.128), (-0.85, 1.193), (-0.6, 1.240), (-0.35, 1.268), (-0.12, 1.279), (0.06, 1.268), (0.22, 1.232), (0.50, 1.100), (0.80, 0.955), (1.05, 0.835)], 0.05)
CABIN_X = curve([(-2.0, 0.52), (-1.6, 0.615), (-1.2, 0.705), (-0.8, 0.768), (-0.4, 0.797), (0.0, 0.805), (0.45, 0.795), (0.9, 0.755)], 0.08)
FRONT_LEAN = curve([(0.05, -0.10), (0.14, -0.055), (0.28, -0.012), (0.42, 0.0), (0.54, -0.010), (0.66, -0.060), (0.80, -0.17)], 0.02)
REAR_LEAN = curve([(0.05, 0.22), (0.18, 0.115), (0.30, 0.045), (0.42, 0.008), (0.52, 0.0), (0.605, 0.006), (0.635, 0.018), (0.665, 0.044), (0.74, 0.052), (0.82, 0.050), (0.865, 0.036), (0.90, 0.030), (0.96, 0.034)], 0.010)


def top_height(x, y):
    """Bonnet, wing crests and rear deck seen from above."""
    cx, cz, hz = CREST_X(y), CREST_Z(y), HOOD_Z(y)
    t = sstep(0.52, 1.0, x / cx)
    beyond = np.maximum(x - cx, 0.0)
    return hz + (cz - hz) * t - 1.6 * beyond * beyond


def flank_width(y, z):
    w = WIDTH(y)
    up, down = np.maximum(z - 0.56, 0.0), np.maximum(0.50 - z, 0.0)
    w = w - 0.62 * up * up - 0.42 * down * down
    # Doors tuck in between the wheels; a soft crease runs along the sill.
    mid = sstep(-0.95, -0.45, y) * (1 - sstep(0.62, 1.0, y))
    w = w - mid * 0.020 * np.exp(-(((z - 0.36) / 0.12) ** 2))
    # Rolled wheel-arch lips.
    for wy, r in ((WHEEL_Y, ARCH_F), (-WHEEL_Y, ARCH_R)):
        rr = np.hypot(y - wy, z - WHEEL_Z)
        w = w + 0.010 * np.exp(-(((rr - r - 0.006) / 0.026) ** 2))
    return w


def field(p, ridge=False):
    x, y, z = np.abs(p[..., 0]), p[..., 1], p[..., 2]
    top = (z - top_height(x, y)) * 0.96
    side = (x - flank_width(y, z)) * 0.985
    nose = (y - (2.255 - 0.30 * x**2 - 0.46 * x**6 + FRONT_LEAN(z))) * 0.93
    tail = ((-2.318 + 0.15 * x**2 + 0.20 * x**6 + REAR_LEAN(z)) - y) * 0.96
    floor = 0.118 + 0.125 * sstep(1.62, 1.95, -y) - z
    r_top = 0.030 + 0.065 * sstep(-2.16, -1.9, y)  # sharp lip on the tail, soft shoulders elsewhere
    round_side = smax(smax(side, tail, 0.17), nose, 0.20)
    body = smax(smax(round_side, top, r_top + 0.03 * sstep(1.0, 1.7, y)), floor, 0.05)
    if ridge:
        return top - round_side

    bend = np.where(y > 0.0, 0.34, -0.20) * sstep(0.0, 0.5, np.abs(y))
    roof = (z - (ROOF_Z(y + bend * x * x) - 0.20 * x * x - 0.9 * x**6)) * 0.86
    lift = np.maximum(z - 0.93, 0.0)
    cabin_w = CABIN_X(y) - 0.70 * lift - 0.62 * lift * lift
    glass = (x - cabin_w) * 0.80
    cabin = smax(roof, glass, 0.085)
    cabin = smax(cabin, 0.80 - z, 0.02)
    return smin(body, cabin, 0.045)


def gradient(p, e=2e-3, f=field):
    g = np.zeros_like(p)
    for k in range(3):
        d = np.zeros(3)
        d[k] = e
        g[..., k] = f(p + d) - f(p - d)
    # The two halves meet flat in the middle.
    g[np.abs(p[..., 0]) < 1e-4, 0] = 0.0
    return g / np.maximum(np.linalg.norm(g, axis=-1, keepdims=True), 1e-9)


def project(p, steps=3, f=field):
    for _ in range(steps):
        g = gradient(p, f=f)
        p = p - g * f(p)[..., None] * 1.05
    return p


def surface_y(x, z, rear):
    """Where a line along the car at (x, z) meets the nose or the tail."""
    a, b = (-2.6, -1.4) if rear else (2.6, 1.4)
    for _ in range(40):
        m = (a + b) / 2
        if field(np.array([x, m, z])) > 0:
            a = m
        else:
            b = m
    return (a + b) / 2


def surface_x(y, z):
    a, b = 1.2, 0.2
    for _ in range(40):
        m = (a + b) / 2
        if field(np.array([m, y, z])) > 0:
            a = m
        else:
            b = m
    return (a + b) / 2


def surface_z(x, y):
    a, b = 1.6, 0.4
    for _ in range(40):
        m = (a + b) / 2
        if field(np.array([x, y, m])) > 0:
            a = m
        else:
            b = m
    return (a + b) / 2


# --- 2D outlines -------------------------------------------------------------------------------------------
def poly_sdf(pts, u, v, r=0.0):
    """Signed distance to a polygon (negative inside), corners rounded by r."""
    pts = np.asarray(pts, float)
    d = np.full(u.shape, 1e9)
    inside = np.zeros(u.shape, bool)
    n = len(pts)
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        e = b - a
        t = np.clip(((u - a[0]) * e[0] + (v - a[1]) * e[1]) / max(e @ e, 1e-12), 0, 1)
        d = np.minimum(d, np.hypot(u - a[0] - t * e[0], v - a[1] - t * e[1]))
        cond = (a[1] > v) != (b[1] > v)
        with np.errstate(divide="ignore", invalid="ignore"):
            xi = (b[0] - a[0]) * (v - a[1]) / (b[1] - a[1]) + a[0]
        inside ^= cond & (u < xi)
    return np.where(inside, -d, d) - r


def line_sdf(pts, u, v):
    pts = np.asarray(pts, float)
    d = np.full(u.shape, 1e9)
    for a, b in zip(pts[:-1], pts[1:]):
        e = b - a
        t = np.clip(((u - a[0]) * e[0] + (v - a[1]) * e[1]) / max(e @ e, 1e-12), 0, 1)
        d = np.minimum(d, np.hypot(u - a[0] - t * e[0], v - a[1] - t * e[1]))
    return d


# --- Mesh with labelled triangles --------------------------------------------------------------------------
class Shell:
    def __init__(self, verts, tris):
        self.v = [tuple(p) for p in verts]
        self.t = [tuple(t) for t in tris]
        self.lab = [0] * len(tris)

    def cut(self, phi, new_label, where=None, only=(0,), drop=False):
        """Split triangles along phi = 0; the part where phi < 0 gets new_label (or is removed)."""
        P = np.array(self.v)
        T = np.array(self.t)
        c = P[T].mean(axis=1)
        sel = np.isin(np.array(self.lab), only)
        if where is not None:
            sel &= where(c)
        val = phi(P)
        val = np.where(np.abs(val) < 1e-6, 1e-6, val)
        edge = {}

        def mid(a, b):
            k = (a, b) if a < b else (b, a)
            if k not in edge:
                p0, p1 = P[k[0]], P[k[1]]
                f0 = val[k[0]]
                lo, hi = 0.0, 1.0
                for _ in range(14):
                    m = (lo + hi) / 2
                    f = phi((p0 + (p1 - p0) * m)[None])[0]
                    if (f < 0) == (f0 < 0):
                        lo = m
                    else:
                        hi = m
                q = p0 + (p1 - p0) * ((lo + hi) / 2)
                self.v.append(tuple(q))
                edge[k] = len(self.v) - 1
            return edge[k]

        nt, nl = [], []
        for i, t in enumerate(self.t):
            lab = self.lab[i]
            if not sel[i]:
                nt.append(t)
                nl.append(lab)
                continue
            neg = [val[j] < 0 for j in t]
            s = sum(neg)
            if s == 0:
                nt.append(t)
                nl.append(lab)
            elif s == 3:
                if not drop:
                    nt.append(t)
                    nl.append(new_label)
            else:
                k = neg.index(s == 1)
                a, b, d = t[k], t[(k + 1) % 3], t[(k + 2) % 3]
                ab, ad = mid(a, b), mid(a, d)
                lone = new_label if s == 1 else lab
                pair = lab if s == 1 else new_label
                for tri, l, isneg in (((a, ab, ad), lone, s == 1), ((ab, b, d), pair, s == 2), ((ab, d, ad), pair, s == 2)):
                    if drop and isneg:
                        continue
                    nt.append(tri)
                    nl.append(l)
        self.t, self.lab = nt, nl

    def seam(self, dist, half, label, where, only=(0,)):
        """Thin line along dist = 0. Cutting the middle first makes sure no stretch of it is missed."""
        s0 = only[0]
        self.cut(dist, s0, where=where, only=only)
        self.cut(lambda p: np.abs(dist(p)) - half, label, where=where, only=only)

    def boundary(self, label):
        """Directed edges around a label's area (the area on the left)."""
        seen = {}
        for t, l in zip(self.t, self.lab):
            if l == label:
                for a, b in ((t[0], t[1]), (t[1], t[2]), (t[2], t[0])):
                    seen[(a, b)] = True
        return [e for e in seen if (e[1], e[0]) not in seen]

    def recess(self, label, offset, wall_label, skip_axis=True):
        """Sink an area by `offset` (vector or function of the points) and close the sides."""
        P = np.array(self.v)
        edges = self.boundary(label)
        used = sorted({j for t, l in zip(self.t, self.lab) if l == label for j in t})
        pts = P[used]
        moved = pts + (offset(pts) if callable(offset) else np.asarray(offset))
        remap = {}
        for j, q in zip(used, moved):
            self.v.append(tuple(q))
            remap[j] = len(self.v) - 1
        for i, l in enumerate(self.lab):
            if l == label:
                self.t[i] = tuple(remap[j] for j in self.t[i])
        for a, b in edges:
            if skip_axis and abs(P[a][0]) < 1e-5 and abs(P[b][0]) < 1e-5:
                continue
            self.t += [(a, b, remap[b]), (a, remap[b], remap[a])]
            self.lab += [wall_label, wall_label]


def base_shell(cell=0.02, target=9000, f=field, lo=(-0.08, -2.44, 0.05), hi=(1.04, 2.36, 1.36)):
    """Even, light mesh of the right half of F = 0."""
    lo, hi = np.array(lo), np.array(hi)
    n = ((hi - lo) / cell).astype(int) + 1
    ax = [lo[k] + np.arange(n[k]) * cell for k in range(3)]
    grid = np.stack(np.meshgrid(*ax, indexing="ij"), axis=-1)
    val = np.empty(grid.shape[:3])
    for i in range(n[0]):
        q = grid[i].copy()
        val[i] = f(q)
    verts, tris, _, _ = marching_cubes(val, 0.0, spacing=(cell,) * 3)
    verts = verts + lo
    me = bpy.data.meshes.new("tmp_shell")
    me.from_pydata([tuple(v) for v in verts], [], [tuple(int(i) for i in t) for t in tris])
    ob = bpy.data.objects.new("tmp_shell", me)
    bpy.context.scene.collection.objects.link(ob)
    mod = ob.modifiers.new("d", "DECIMATE")
    mod.ratio = min(1.0, target / len(tris))
    dg = bpy.context.evaluated_depsgraph_get()
    ev = ob.evaluated_get(dg).to_mesh()
    ev.calc_loop_triangles()
    v = np.array([p.co[:] for p in ev.vertices])
    t = np.array([lt.vertices[:] for lt in ev.loop_triangles])
    bpy.data.objects.remove(ob)
    v = project(v, f=f)
    # Outward winding.
    nrm = np.cross(v[t[:, 1]] - v[t[:, 0]], v[t[:, 2]] - v[t[:, 0]])
    if (nrm * gradient(v[t].mean(axis=1), f=f)).sum() < 0:
        t = t[:, ::-1]
    return Shell(v, t)


def to_object(shell, name, label_mats, mats, smooth_labels, f=field):
    """Mirror the half shell and write it as one object. label_mats: label -> index in mats."""
    P = np.array(shell.v)
    T = np.array(shell.t)
    L = np.array(shell.lab)
    keep = np.isin(L, list(label_mats))
    T, L = T[keep], L[keep]
    used, inv = np.unique(T, return_inverse=True)
    T = inv.reshape(-1, 3)
    P = P[used]
    centre = np.abs(P[:, 0]) < 2e-4
    P[centre, 0] = 0.0
    n = len(P)
    M = P * np.array([-1, 1, 1])
    idx = np.arange(n) + n
    idx[centre] = np.arange(n)[centre]
    V = np.vstack([P, M])
    F = np.vstack([T, idx[T][:, ::-1]])
    LL = np.concatenate([L, L])
    ok = (F[:, 0] != F[:, 1]) & (F[:, 1] != F[:, 2]) & (F[:, 0] != F[:, 2])
    F, LL = F[ok], LL[ok]
    _, first = np.unique(np.sort(F, axis=1), axis=0, return_index=True)
    F, LL = F[first], LL[first]
    used, inv = np.unique(F, return_inverse=True)
    F = inv.reshape(-1, 3)
    V = V[used]
    G = gradient(np.abs(V) * np.array([1, 0, 0]) + V * np.array([0, 1, 1]), f=f)
    G[:, 0] *= np.where(V[:, 0] < 0, -1, 1)

    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(p) for p in V], [], [tuple(int(i) for i in t) for t in F])
    for m in mats:
        me.materials.append(m)
    fn = np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]])
    fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-12)
    normals = np.repeat(fn, 3, axis=0)
    smooth = np.isin(LL, list(smooth_labels))
    vi = F.reshape(-1)
    s3 = np.repeat(smooth, 3)
    normals[s3] = G[vi][s3]
    me.polygons.foreach_set("material_index", np.array([label_mats[l] for l in LL], dtype=np.int32))
    me.polygons.foreach_set("use_smooth", np.ones(len(F), dtype=bool))
    me.normals_split_custom_set([tuple(q) for q in normals])
    me.update()
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    return ob


# --- Labels ------------------------------------------------------------------------------------------------
PAINT, GLASS, TRIM, GAP, TAIL, TAIL_BLACK, GRILLE, WALL, LAMP, LOWER, INTAKE, VENT, SILL = range(13)

LAMP_C = np.array([0.665, 1.80, 0.735])
LAMP_N = np.array([0.20, 0.70, 0.68])
LAMP_N = LAMP_N / np.linalg.norm(LAMP_N)


def lamp_axes():
    u = np.cross([0.0, 0.0, 1.0], LAMP_N)
    u /= np.linalg.norm(u)  # across
    return u, np.cross(LAMP_N, u)  # up the lens


def build_shell():
    s = base_shell()
    s.cut(lambda p: p[:, 0], 0, drop=True)
    P = np.array(s.v)
    P[np.abs(P[:, 0]) < 2e-4, 0] = 0.0
    s.v = [tuple(q) for q in P]

    # Run mesh edges along the lip of the tail.
    s.cut(lambda p: field(p, ridge=True), 0, where=lambda c: (c[:, 1] < -1.9) & (c[:, 2] > 0.8))

    # Wheel openings.
    for wy, r in ((WHEEL_Y, ARCH_F), (-WHEEL_Y, ARCH_R)):
        s.cut(lambda p, wy=wy, r=r: np.hypot(p[:, 1] - wy, (p[:, 2] - WHEEL_Z) * 0.985) - r, 0, where=lambda c: c[:, 0] > 0.45, drop=True)

    side = lambda c: (c[:, 0] > 0.42) & (c[:, 2] > 0.90)  # noqa: E731
    window = [(0.555, 0.965), (0.38, 1.052), (0.16, 1.135), (-0.05, 1.170), (-0.30, 1.178), (-0.60, 1.156), (-0.88, 1.094), (-1.08, 1.022), (-1.165, 0.985), (-1.08, 0.972), (-0.60, 0.962), (0.20, 0.956)]
    s.cut(lambda p: poly_sdf(window, p[:, 1], p[:, 2], 0.002), GLASS, where=side)
    s.cut(lambda p: poly_sdf(window, p[:, 1], p[:, 2], 0.020), TRIM, where=side)
    s.seam(lambda p: p[:, 1] + 0.45 + 0.25 * (p[:, 2] - 0.95), 0.022, TRIM, side, only=(GLASS,))

    def screen(p):
        return p[:, 1] + 0.34 * p[:, 0] ** 2, p[:, 0]

    ws = [(0.900, -0.3), (0.895, 0.635), (0.265, 0.505), (0.245, 0.40), (0.235, -0.3)]
    front = lambda c: (c[:, 1] > -0.05) & (c[:, 1] < 1.2) & (c[:, 2] > 0.80) & (c[:, 0] < 0.80)  # noqa: E731
    s.cut(lambda p: poly_sdf(ws, *screen(p), 0.0), GLASS, where=front)
    s.cut(lambda p: poly_sdf(ws, *screen(p), 0.013), TRIM, where=front)

    def back(p):
        return p[:, 1] - 0.20 * p[:, 0] ** 2, p[:, 0]

    rg = [(-0.80, -0.3), (-0.80, 0.41), (-0.86, 0.465), (-1.42, 0.405), (-1.46, 0.36), (-1.47, -0.3)]
    rear = lambda c: (c[:, 1] < -0.6) & (c[:, 1] > -1.75) & (c[:, 2] > 0.90) & (c[:, 0] < 0.62)  # noqa: E731
    s.cut(lambda p: poly_sdf(rg, *back(p), 0.0), GLASS, where=rear)
    s.cut(lambda p: poly_sdf(rg, *back(p), 0.022), TRIM, where=rear)

    # Engine lid louvres.
    grille = [(-1.60, -0.3), (-1.60, 0.375), (-1.93, 0.345), (-1.93, -0.3)]
    s.cut(lambda p: poly_sdf(grille, p[:, 1], p[:, 0], 0.02), GRILLE, where=lambda c: (c[:, 2] > 0.84) & (c[:, 1] < -1.5) & (c[:, 1] > -2.1))

    # Tail: full-width light strip in a black band.
    tail_zone = lambda c: (c[:, 1] < -1.93) & (c[:, 2] > 0.62) & (c[:, 2] < 0.90)  # noqa: E731
    bend = lambda p: p[:, 2] - 0.030 * p[:, 0] ** 2  # noqa: E731
    s.cut(lambda p: np.where(p[:, 1] < -1.9, bend(p) - 0.779, 1.0), 0, where=tail_zone)
    s.cut(lambda p: np.maximum(np.abs(bend(p) - 0.779) - (0.0070 + 0.011 * sstep(0.48, 0.60, p[:, 0])), p[:, 1] + 2.05), TAIL, where=tail_zone)
    s.cut(lambda p: np.maximum(np.abs(bend(p) - 0.773) - 0.033, p[:, 1] + 2.03), TAIL_BLACK, where=tail_zone)

    # Lower rear bumper, outlets, front intakes, bonnet nostrils.
    low = lambda p: p[:, 2] - (0.300 + 0.10 * sstep(0.50, 0.80, p[:, 0]) - 0.02 * sstep(0.0, 0.3, p[:, 0]) + 0.098 * (1.0 - sstep(0.165, 0.205, p[:, 0])))  # noqa: E731
    s.cut(lambda p: np.maximum(low(p), p[:, 1] + 1.45), LOWER, where=lambda c: c[:, 1] < -1.4)
    # Open the corners under the bumper: from behind you should see the tyres standing on the road.
    s.cut(lambda p: np.maximum(np.maximum(p[:, 2] - 0.335, 0.625 - p[:, 0]), p[:, 1] + 1.52), LOWER, where=lambda c: (c[:, 1] < -1.4) & (c[:, 0] > 0.5) & (c[:, 2] < 0.45), only=(LOWER,), drop=True)
    slot = [(0.60, 0.470), (0.785, 0.480), (0.80, 0.560), (0.66, 0.545)]
    s.cut(lambda p: poly_sdf(slot, p[:, 0], p[:, 2], 0.012), VENT, where=lambda c: (c[:, 1] < -1.8))
    mouth = [(-0.3, 0.185), (0.40, 0.185), (0.455, 0.355), (0.40, 0.392), (-0.3, 0.392)]
    nose = lambda c: c[:, 1] > 1.75  # noqa: E731
    s.cut(lambda p: poly_sdf(mouth, p[:, 0], p[:, 2], 0.014), INTAKE, where=nose)
    cheek = [(0.545, 0.205), (0.775, 0.225), (0.815, 0.395), (0.60, 0.385)]
    s.cut(lambda p: poly_sdf(cheek, p[:, 0], p[:, 2], 0.014), INTAKE, where=nose)
    nostril = [(1.925, 0.11), (1.985, 0.10), (1.955, 0.435), (1.90, 0.425)]
    s.cut(lambda p: poly_sdf(nostril, p[:, 1] + 0.10 * p[:, 0] ** 2, p[:, 0], 0.010), VENT, where=lambda c: (c[:, 1] > 1.7) & (c[:, 2] > 0.55) & (c[:, 0] < 0.55))

    # Headlamps: an oval on the wing.
    u, v = lamp_axes()

    def lamp(p):
        q = p - LAMP_C
        a, b = q @ u, q @ v
        return (np.sqrt((a / 0.108) ** 2 + (b / 0.142) ** 2) - 1.0) * 0.12

    near = lambda c: (c[:, 1] > 1.5) & (c[:, 0] > 0.45) & (c[:, 2] > 0.52)  # noqa: E731
    s.cut(lamp, LAMP, where=near)
    s.cut(lambda p: lamp(p) - 0.005, TRIM, where=near)

    # Black sill and chin.
    s.cut(lambda p: p[:, 2] - (0.158 + 0.02 * sstep(-0.6, -0.9, -np.abs(p[:, 1]))), SILL)

    # Shut lines.
    gap = 0.0028
    door = [(0.30, 0.985), (0.70, 0.93), (0.785, 0.80), (0.805, 0.50), (0.78, 0.30), (0.72, 0.225), (-0.44, 0.225), (-0.53, 0.30), (-0.60, 0.55), (-0.62, 0.80), (-0.56, 0.985)]
    s.seam(lambda p: poly_sdf(door, p[:, 1], p[:, 2], 0.03), gap, GAP, lambda c: (c[:, 0] > 0.7) & (np.abs(c[:, 1]) < 1.0) & (c[:, 2] < 0.955))
    lid = [(0.985, -0.6), (0.965, 0.45), (0.93, 0.585), (1.10, 0.590), (1.55, 0.545), (1.90, 0.485), (2.02, 0.43), (2.065, 0.25), (2.075, -0.6)]
    s.seam(lambda p: poly_sdf(lid, p[:, 1], p[:, 0], 0.01), gap, GAP, lambda c: (c[:, 1] > 0.85) & (c[:, 2] > 0.52) & (c[:, 0] < 0.68))
    deck = [(-1.545, -0.6), (-1.545, 0.42), (-1.62, 0.505), (-1.90, 0.505), (-2.05, 0.49), (-2.60, 0.49), (-2.60, -0.6)]
    s.seam(lambda p: poly_sdf(deck, p[:, 1], p[:, 0], 0.01), gap, GAP, lambda c: (c[:, 1] < -1.45) & (c[:, 2] > 0.815))
    s.seam(lambda p: p[:, 2] - np.interp(p[:, 1], [1.5, 1.70, 1.86, 2.4], [0.50, 0.555, 0.580, 0.595]), gap, GAP, lambda c: (c[:, 1] > 1.5) & (c[:, 0] > 0.60) & (c[:, 2] < 0.68))
    s.seam(lambda p: p[:, 2] - np.interp(p[:, 1], [-2.0, -1.85, -1.70, -1.5], [0.70, 0.672, 0.625, 0.53]), gap, GAP, lambda c: (c[:, 1] < -1.45) & (c[:, 1] > -2.0) & (c[:, 2] < 0.74) & (c[:, 2] > 0.48))
    s.seam(lambda p: np.hypot(p[:, 1] - 1.0, p[:, 2] - 0.80) - 0.066, 0.0018, GAP, lambda c: (c[:, 0] > 0.6) & (c[:, 1] > 0.85) & (c[:, 1] < 1.15) & (c[:, 2] > 0.7))

    lens = [t for t, l in zip(s.t, s.lab) if l == LAMP]
    lens_shell = Shell(list(s.v), lens)
    s.recess(LAMP, -LAMP_N * 0.060, WALL)
    s.recess(GRILLE, (0, 0, -0.035), WALL)
    s.recess(INTAKE, (0, -0.10, 0), WALL)
    s.recess(VENT, lambda p: np.where(p[:, 1:2] > 0, np.array([[0, -0.01, -0.035]]), np.array([[0, 0.06, 0]])), WALL)
    s.recess(TAIL_BLACK, (0, 0.006, 0), WALL)
    s.recess(TAIL, (0, 0.003, 0), WALL)

    # Wheel wells.
    P = np.array(s.v)
    count = {}
    for t in s.t:
        for a, b in ((t[0], t[1]), (t[1], t[2]), (t[2], t[0])):
            count[(a, b)] = 1
    for a, b in [e for e in count if (e[1], e[0]) not in count]:
        pa, pb = P[a], P[b]
        if min(pa[0], pb[0]) < 0.45:
            continue
        s.v += [(0.52, pa[1], pa[2]), (0.52, pb[1], pb[2])]
        k = len(s.v)
        s.t += [(b, a, k - 2), (b, k - 2, k - 1)]
        s.lab += [WALL, WALL]
    return s, lens_shell


# --- Fittings ----------------------------------------------------------------------------------------------
class Parts:
    """Loose fittings collected into one mesh. Edges sharper than 32 degrees stay sharp."""

    def __init__(self):
        self.bm = bmesh.new()
        self.uv = self.bm.loops.layers.uv.new("UVMap")

    def grid(self, rows, mat, closed=False, cap=False):
        vs = [[self.bm.verts.new(p) for p in r] for r in rows]
        m = len(rows[0])
        for a, b in zip(vs[:-1], vs[1:]):
            for k in range(m if closed else m - 1):
                q = (a[k], a[(k + 1) % m], b[(k + 1) % m], b[k])
                f = self.bm.faces.new(q)
                f.material_index = mat
        if cap:
            for r in (vs[0][::-1], vs[-1]):
                self.bm.faces.new(r).material_index = mat

    def tube(self, path, radii, mat, segs=10, squash=1.0, cap=True):
        path = [np.asarray(p, float) for p in path]
        radii = radii if hasattr(radii, "__len__") else [radii] * len(path)
        rows, ref = [], None
        for i, p in enumerate(path):
            d = path[min(i + 1, len(path) - 1)] - path[max(i - 1, 0)]
            d /= np.linalg.norm(d)
            if ref is None:
                ref = np.cross(d, [0.0, 0.0, 1.0] if abs(d[2]) < 0.9 else [1.0, 0.0, 0.0])
            ref = ref - d * (ref @ d)
            ref /= np.linalg.norm(ref)
            w = np.cross(d, ref)
            rows.append([tuple(p + (ref * math.cos(a) * squash + w * math.sin(a)) * radii[i]) for a in np.linspace(0, math.tau, segs, endpoint=False)])
        self.grid(rows, mat, closed=True, cap=cap)

    def box(self, c, size, mat, rot=None):
        c, h = np.asarray(c, float), np.asarray(size, float) / 2
        R = np.eye(3) if rot is None else rot
        pt = lambda x, y, z: tuple(c + R @ (h * np.array([x, y, z])))  # noqa: E731
        self.grid([[pt(-1, -1, z), pt(1, -1, z), pt(1, 1, z), pt(-1, 1, z)] for z in (-1, 1)], mat, closed=True, cap=True)

    def finish(self, name, mats):
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        for f in self.bm.faces:
            f.smooth = True
        for e in self.bm.edges:
            e.smooth = len(e.link_faces) == 2 and e.calc_face_angle(0.0) < math.radians(32)
        me = bpy.data.meshes.new(name)
        self.bm.to_mesh(me)
        self.bm.free()
        for m in mats:
            me.materials.append(m)
        ob = bpy.data.objects.new(name, me)
        bpy.context.scene.collection.objects.link(ob)
        return ob


def rot_x(a):
    return np.array([[1, 0, 0], [0, math.cos(a), -math.sin(a)], [0, math.sin(a), math.cos(a)]])


def rot_z(a):
    return np.array([[math.cos(a), -math.sin(a), 0], [math.sin(a), math.cos(a), 0], [0, 0, 1]])


def aerofoil(chord, thick, camber, n=9):
    """Closed section, leading edge at (0, 0), chord running rearwards (-y)."""
    t = (1 - np.cos(np.linspace(0, math.pi, n))) / 2
    half = thick * chord * 5 * (0.2969 * np.sqrt(t) - 0.1260 * t - 0.3516 * t**2 + 0.2843 * t**3 - 0.1036 * t**4)
    mid = -camber * chord * 4 * t * (1 - t)
    up = list(zip(-t * chord, mid + half + 0.0012))
    low = list(zip(-t * chord, mid - half - 0.0012))
    return up + low[::-1][0:-1]


def build_fittings(mats):
    """Wing, mirrors, exhausts, diffuser, splitter, lamps and the other bolted-on parts."""
    PAINT_M, _, CARBON, CHROME, DRL, TAIL_M, _, MATTE, PLATE, _ = range(10)
    k = Parts()

    # Swan-neck rear wing.
    wing_y, wing_z, half = -2.02, 1.205, 0.815
    rows = []
    for x in np.linspace(-half, half, 21):
        e = abs(x) / half
        chord = 0.285 - 0.02 * e * e
        droop = -0.030 * sstep(0.72, 1.0, e)
        a = math.radians(-9.0 + 4.0 * sstep(0.7, 1.0, e))
        rows.append([(x, wing_y + py * math.cos(a) - pz * math.sin(a), wing_z + droop + py * math.sin(a) + pz * math.cos(a)) for py, pz in aerofoil(chord, 0.095, 0.045)])
    k.grid(rows, CARBON, closed=True, cap=True)
    k.tube([(x, wing_y - 0.272, wing_z + 0.058 - 0.030 * sstep(0.72, 1.0, abs(x) / half)) for x in np.linspace(-half + 0.02, half - 0.02, 15)], 0.006, MATTE, segs=5)
    for sg in (-1, 1):
        x = sg * (half + 0.004)
        prof = [(wing_y + 0.035, wing_z + 0.020), (wing_y - 0.06, wing_z + 0.055), (wing_y - 0.30, wing_z + 0.085), (wing_y - 0.325, wing_z + 0.05), (wing_y - 0.30, wing_z - 0.085), (wing_y - 0.10, wing_z - 0.10), (wing_y + 0.02, wing_z - 0.05)]
        k.grid([[(x - 0.005, a, b) for a, b in prof], [(x + 0.005, a, b) for a, b in prof]], CARBON, closed=True, cap=True)
        # Neck: up from the deck, over the leading edge and down on to the top of the wing.
        nx = sg * 0.365
        zb = surface_z(0.365, -1.72)
        path = [(nx, -1.70, zb - 0.02), (nx, -1.735, zb + 0.10), (nx, -1.80, zb + 0.215), (nx, -1.89, zb + 0.305), (nx, -1.99, zb + 0.345), (nx, -2.08, wing_z + 0.062), (nx, -2.15, wing_z + 0.045)]
        pts = np.array(path)
        t = np.linspace(0, 1, len(pts))
        q = np.linspace(0, 1, 15)
        fine = np.stack([PchipInterpolator(t, pts[:, c])(q) for c in range(3)], axis=1)
        w = np.interp(q, [0, 0.3, 0.8, 1], [0.062, 0.040, 0.034, 0.030])
        rows = []
        for i, p in enumerate(fine):
            d = fine[min(i + 1, 14)] - fine[max(i - 1, 0)]
            n = np.array([0, -d[2], d[1]]) / np.hypot(d[1], d[2])
            rows.append([tuple(p + n * w[i] * a + np.array([b, 0, 0])) for a, b in ((-1, -0.003), (-0.8, -0.008), (0.8, -0.008), (1, -0.003), (1, 0.003), (0.8, 0.008), (-0.8, 0.008), (-1, 0.003))])
        k.grid(rows, CARBON, closed=True, cap=True)
        k.box((nx, -2.13, wing_z + 0.028), (0.05, 0.10, 0.018), MATTE, rot_x(math.radians(9)))

    # Louvres over the engine and the raised brake light.
    for i in range(7):
        y = -1.625 - 0.046 * i
        zc = surface_z(0.0, y)
        k.tube([(x, y, surface_z(abs(x), y) - 0.006) for x in np.linspace(-0.345, 0.345, 9)], 0.0085, MATTE, segs=6, squash=1.7)
        del zc
    k.box((0, -1.515, surface_z(0, -1.515) + 0.002), (0.30, 0.012, 0.010), TAIL_M)

    # Diffuser fins, twin exhaust, number plate.
    for x in (-0.60, -0.42, -0.255, 0.255, 0.42, 0.60):
        y0 = surface_y(abs(x), 0.285, True)
        k.grid([[(x + o, y0 + 0.20, 0.125), (x + o, y0 - 0.02, 0.150), (x + o, y0 - 0.020, 0.21), (x + o, y0 + 0.01, 0.285), (x + o, y0 + 0.20, 0.285)] for o in (-0.005, 0.005)], MATTE, closed=True, cap=True)
    ye = surface_y(0.09, 0.335, True)
    k.box((0, ye + 0.035, 0.320), (0.34, 0.07, 0.125), MATTE)
    for sg in (-1, 1):
        x = sg * 0.066
        ring = lambda r, y: [(x + r * math.cos(a), y, 0.322 + r * math.sin(a)) for a in np.linspace(0, math.tau, 24, endpoint=False)]  # noqa: E731
        k.grid([ring(0.050, ye + 0.02), ring(0.053, ye - 0.045), ring(0.0545, ye - 0.062), ring(0.051, ye - 0.066), ring(0.046, ye - 0.060)], CHROME, closed=True)
        k.grid([ring(0.046, ye - 0.060), ring(0.044, ye + 0.03), ring(0.004, ye + 0.031)], MATTE, closed=True)
    yp = surface_y(0.0, 0.50, True) - 0.012
    k.box((0, yp + 0.007, 0.500), (0.540, 0.014, 0.132), MATTE)
    vs = [k.bm.verts.new((x, yp - 0.0012, z)) for x, z in ((-0.26, 0.445), (0.26, 0.445), (0.26, 0.555), (-0.26, 0.555))]
    f = k.bm.faces.new(vs)
    f.material_index = PLATE
    for lp, uv in zip(f.loops, ((0, 0), (1, 0), (1, 1), (0, 1))):
        lp[k.uv].uv = uv
    # Undertray rising towards the tail.
    k.box((0, -1.93, 0.185), (1.02, 0.62, 0.012), MATTE, rot_x(math.radians(-9)))
    # Reflectors in the bumper corners.
    for sg in (-1, 1):
        k.tube([(sg * x, surface_y(x, 0.405, True) - 0.002, 0.405) for x in np.linspace(0.56, 0.76, 6)], 0.007, TAIL_M, segs=6)

    # Front splitter and side blades.
    front = [(x, surface_y(abs(x), 0.135, False)) for x in np.linspace(-0.82, 0.82, 27)]
    k.grid([[(x, y - 0.10, 0.092), (x, y + 0.040, 0.092), (x, y + 0.046, 0.100), (x, y + 0.038, 0.108), (x, y - 0.10, 0.118)] for x, y in front], CARBON, closed=True, cap=True)
    for sg in (-1, 1):
        ys = np.linspace(-0.80, 0.80, 13)
        k.grid([[(sg * (surface_x(y, 0.16) + o), y, z) for o, z in ((-0.10, 0.100), (0.024, 0.100), (0.030, 0.112), (0.012, 0.128), (-0.04, 0.150))] for y in ys], CARBON, closed=True, cap=True)

    # Intake bars and daytime strips.
    for z in (0.225, 0.262, 0.299, 0.336, 0.373):
        k.tube([(x, surface_y(abs(x), z, False) - 0.030, z) for x in np.linspace(-0.46, 0.46, 13)], 0.0055, MATTE, segs=5)
        for sg in (-1, 1):
            if z < 0.36:
                k.tube([(sg * x, surface_y(x, z, False) - 0.030, z) for x in np.linspace(0.54, 0.82, 5)], 0.0055, MATTE, segs=5)
    for sg in (-1, 1):
        k.tube([(sg * x, surface_y(x, 0.418 + 0.03 * (x - 0.55), False) + 0.001, 0.418 + 0.03 * (x - 0.55)) for x in np.linspace(0.545, 0.80, 8)], 0.0055, DRL, segs=6)

    # Lamp internals: projector, ring and the four-point signature.
    u, v = lamp_axes()
    for sg in (-1, 1):
        flip = np.array([sg, 1, 1])
        base = LAMP_C - LAMP_N * 0.050
        disc = lambda r, d, a0=0.0, b0=0.0, n=20: [tuple((base + u * (a0 + r * math.cos(a)) + v * (b0 + r * math.sin(a)) + LAMP_N * d) * flip) for a in np.linspace(0, math.tau, n, endpoint=False)]  # noqa: E731
        k.grid([disc(0.050, 0.0), disc(0.047, 0.026), disc(0.040, 0.030), disc(0.037, 0.022)], CHROME, closed=True)
        k.grid([disc(0.037, 0.022), disc(0.024, 0.032), disc(0.002, 0.036)], DRL, closed=True)
        for sa in (-1, 1):
            for sb in (-1, 1):
                k.grid([disc(0.016, 0.0, sa * 0.056, sb * 0.080, 10), disc(0.016, 0.024, sa * 0.056, sb * 0.080, 10), disc(0.013, 0.027, sa * 0.056, sb * 0.080, 10)], DRL, closed=True, cap=True)

    # Mirrors.
    for sg in (-1, 1):
        c = np.array([sg * 0.985, 0.50, 1.005])
        rows = []
        for t in np.linspace(0.0, 1.0, 9):
            y = 0.075 - 0.150 * t
            r = max(0.02, math.sqrt(max(0.0, 1 - (1 - min(1.0, t * 1.5)) ** 2)))
            rows.append([tuple(c + np.array([sg * 0.108 * r * np.sign(math.cos(a)) * abs(math.cos(a)) ** 0.7, y + 0.03 * sg * math.cos(a) * sg * -0.6, 0.066 * r * np.sign(math.sin(a)) * abs(math.sin(a)) ** 0.75])) for a in np.linspace(0, math.tau, 18, endpoint=False)])
        k.grid(rows, PAINT_M, closed=True, cap=False)
        back = [tuple(np.array(p) + np.array([0, 0.004, 0])) for p in rows[-1]]
        k.grid([rows[-1], [tuple(c + (np.array(p) - c) * np.array([0.93, 1, 0.92])) for p in rows[-1]], [tuple(c + (np.array(p) - c) * np.array([0.92, 0.95, 0.91])) for p in back]], MATTE, closed=True)
        k.grid([[tuple(c + (np.array(p) - c) * np.array([0.92, 0.95, 0.91])) for p in back], [tuple(c + np.array([0, -0.071, 0]))] * 18], CHROME, closed=True)
        k.tube([(sg * 0.80, 0.525, 0.945), (sg * 0.87, 0.52, 0.968), (sg * 0.955, 0.51, 0.985)], [0.020, 0.015, 0.018], MATTE, segs=8, squash=1.5)
        # Flush door handle and wiper.
        k.tube([(sg * (surface_x(y, 0.80) + 0.002), y, 0.80 + 0.03 * (y + 0.3)) for y in np.linspace(-0.47, -0.27, 6)], [0.004, 0.011, 0.012, 0.012, 0.011, 0.004], PAINT_M, segs=8, squash=0.6)
    for x0, x1, y0, y1 in ((-0.52, 0.02, 0.80, 0.70), (0.02, 0.50, 0.885, 0.74)):
        k.tube([(x, y, surface_z(abs(x), y) + 0.010) for x, y in zip(np.linspace(x0, x1, 9), np.linspace(y0, y1, 9))], 0.006, MATTE, segs=5)
    # Brake calipers, ahead of the rear discs and behind the front ones.
    for wy, a0, r in ((WHEEL_Y, math.radians(180), 0.172), (-WHEEL_Y, math.radians(0), 0.166)):
        for sg in (-1, 1):
            rows = []
            for a in np.linspace(a0 - 0.52, a0 + 0.52, 9):
                e = 1 - 0.35 * (abs(a - a0) / 0.52) ** 4
                rows.append([(sg * (0.766 + o * 0.042), wy + math.cos(a) * (r + h * 0.046 * e), WHEEL_Z + math.sin(a) * (r + h * 0.046 * e)) for o, h in ((-1, -1), (0.8, -1), (1.0, -0.6), (1.0, 0.6), (0.8, 1), (-1, 1))])
            k.grid(rows, 6, closed=True, cap=True)
    return k.finish("Porsche911_Fittings", mats)


def build_car(mats):
    shell, lens = build_shell()
    label_mats = {PAINT: 0, GLASS: 1, TRIM: 7, GAP: 7, TAIL: 5, TAIL_BLACK: 7, GRILLE: 7, WALL: 7, LAMP: 7, LOWER: 7, INTAKE: 7, VENT: 7, SILL: 7}
    body = to_object(shell, "Porsche911_Body", label_mats, mats, {PAINT, GLASS, TRIM, TAIL, TAIL_BLACK, LOWER, SILL})
    to_object(lens, "Porsche911_Lenses", {0: 9}, mats, {0})
    build_fittings(mats)
    return body
