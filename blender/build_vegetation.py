"""
Headless Blender 5.2 script: leaf cards and trees for the Oulu circuit.

Leaf cards are small modelled twigs rendered to texture (colour + coverage, and normals), so the crowns are
made of real leaf shapes. Trees are branched stems with those cards along the twigs, in two levels of detail.

    blender --background --python blender/build_vegetation.py
    (or: pip install bpy==5.2.0 numpy && python blender/build_vegetation.py)

Outputs:
  - public/textures/foliage_col.webp / foliage_nor.webp  (columns: birch, linden, spruce; upper row in leaf, lower row bare)
  - public/models/oulu_trees.glb                         (Tree_<kind><variant>_LOD<0|1>)
"""

import math
import os
import random
import sys
import tempfile

import bpy
import bmesh
import numpy as np
from mathutils import Matrix, Vector

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
CELL = 512
KINDS = ("birch", "linden", "spruce")


def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


# ---------------------------------------------------------------------------------------------------
# Leaf cards
# ---------------------------------------------------------------------------------------------------
def card_materials():
    """Two flat render passes per object: albedo with contact darkening, and normals."""
    mats = {}
    for name in ("leaf", "wood"):
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        nt = m.node_tree
        nt.nodes.clear()
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        emi = nt.nodes.new("ShaderNodeEmission")
        col = nt.nodes.new("ShaderNodeVertexColor")
        col.layer_name = "Col"
        ao = nt.nodes.new("ShaderNodeAmbientOcclusion")
        ao.inputs["Distance"].default_value = 0.09
        ao.samples = 8
        mix = nt.nodes.new("ShaderNodeMix")
        mix.data_type = "RGBA"
        mix.blend_type = "MULTIPLY"
        mix.inputs["Factor"].default_value = 0.75
        nt.links.new(col.outputs["Color"], mix.inputs[6])
        nt.links.new(ao.outputs["AO"], mix.inputs[7])
        nt.links.new(mix.outputs[2], emi.inputs["Color"])
        nt.links.new(emi.outputs["Emission"], out.inputs["Surface"])
        mats[name] = m
    n = bpy.data.materials.new("normals")
    n.use_nodes = True
    nt = n.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    emi = nt.nodes.new("ShaderNodeEmission")
    geo = nt.nodes.new("ShaderNodeNewGeometry")
    # Leaves seen from behind still face the viewer.
    dot = nt.nodes.new("ShaderNodeSeparateXYZ")
    sgn = nt.nodes.new("ShaderNodeMath")
    sgn.operation = "SIGN"
    scale = nt.nodes.new("ShaderNodeVectorMath")
    scale.operation = "SCALE"
    half = nt.nodes.new("ShaderNodeVectorMath")
    half.operation = "MULTIPLY_ADD"
    half.inputs[1].default_value = (0.5, 0.5, 0.5)
    half.inputs[2].default_value = (0.5, 0.5, 0.5)
    nt.links.new(geo.outputs["Normal"], dot.inputs[0])
    nt.links.new(dot.outputs["Z"], sgn.inputs[0])
    nt.links.new(geo.outputs["Normal"], scale.inputs[0])
    nt.links.new(sgn.outputs[0], scale.inputs["Scale"])
    nt.links.new(scale.outputs[0], half.inputs[0])
    nt.links.new(half.outputs[0], emi.inputs["Color"])
    nt.links.new(emi.outputs[0], out.inputs["Surface"])
    mats["normals"] = n
    return mats


def srgb(hex_str):
    c = [int(hex_str[i : i + 2], 16) / 255 for i in (1, 3, 5)]
    return [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in c]


def to_srgb(x):
    return min(1.0, x * 12.92 if x <= 0.0031308 else 1.055 * x ** (1 / 2.4) - 0.055)


class CardMesh:
    def __init__(self):
        self.bm = bmesh.new()
        self.col = self.bm.loops.layers.color.new("Col")

    def face(self, pts, color):
        f = self.bm.faces.new([self.bm.verts.new(p) for p in pts])
        for lp in f.loops:
            lp[self.col] = (*[to_srgb(c) for c in color], 1.0)  # byte colour layers store sRGB
        return f

    def stick(self, a, b, ra, rb, color):
        d = (b - a).normalized()
        side = d.cross(Vector((0, 0, 1)))
        side = side.normalized() if side.length > 1e-4 else Vector((1, 0, 0))
        up = side.cross(d).normalized()
        n = 5
        ring = [(math.cos(math.tau * k / n), math.sin(math.tau * k / n)) for k in range(n)]
        for k in range(n):
            (c0, s0), (c1, s1) = ring[k], ring[(k + 1) % n]
            self.face(
                [a + (side * c0 + up * s0) * ra, a + (side * c1 + up * s1) * ra, b + (side * c1 + up * s1) * rb, b + (side * c0 + up * s0) * rb],
                color,
            )

    def leaf(self, base, direction, normal, length, width, color, shape="ovate"):
        d = direction.normalized()
        s = d.cross(normal).normalized()
        n = s.cross(d).normalized()
        if shape == "ovate":  # birch: broad near the stalk, drawn-out tip
            prof = [(0.0, 0.06), (0.10, 0.62), (0.28, 1.0), (0.50, 0.80), (0.74, 0.40), (1.0, 0.0)]
        else:  # linden: heart shaped
            prof = [(0.0, 0.30), (0.08, 0.82), (0.30, 1.0), (0.55, 0.84), (0.80, 0.42), (1.0, 0.0)]
        fold = 0.22 * width
        for a, b in zip(prof[:-1], prof[1:]):
            for sg in (-1, 1):
                q = []
                for t, w in ((a[0], 0), (a[0], a[1]), (b[0], b[1]), (b[0], 0)):
                    droop = -0.18 * length * t * t
                    q.append(base + d * (t * length) + s * (sg * w * width * 0.5) + n * (fold * w + droop))
                shade = 1.0 if sg > 0 else 0.90
                q2 = []
                for p in q:
                    if not q2 or (p - q2[-1]).length > 1e-6:
                        q2.append(p)
                if len(q2) >= 3 and (q2[0] - q2[-1]).length < 1e-6:
                    q2.pop()
                if len(q2) >= 3:
                    self.face(q2 if sg > 0 else q2[::-1], [c * shade for c in color])

    def finish(self, name, mat):
        me = bpy.data.meshes.new(name)
        self.bm.to_mesh(me)
        self.bm.free()
        ob = bpy.data.objects.new(name, me)
        me.materials.append(mat)
        bpy.context.scene.collection.objects.link(ob)
        return ob


def jitter(c, rng, amt):
    k = 1 + rng.uniform(-amt, amt)
    warm = rng.uniform(-amt, amt) * 0.6
    return [max(0.0, c[0] * k * (1 + warm)), c[1] * k, max(0.0, c[2] * k * (1 - warm))]


def build_twig(kind, bare, rng):
    """Card spans x,y in [-0.5, 0.5]; it hangs from (0, 0.5) for birch and grows up from (0, -0.5) otherwise."""
    cm = CardMesh()
    bark = srgb("#4a3b30") if kind != "birch" else srgb("#4b3a34")
    if kind == "spruce":
        green = [srgb("#27402a"), srgb("#31502f"), srgb("#1f3524"), srgb("#3c5a34")]
        stem = [Vector((0, -0.49 + 0.96 * t, 0.02 * math.sin(3 * t))) for t in np.linspace(0, 1, 9)]
        for a, b in zip(stem[:-1], stem[1:]):
            cm.stick(a, b, 0.009, 0.007, bark)

        def needles(a, b, dens, ln):
            d = b - a
            for k in range(int(d.length * dens)):
                p = a + d * rng.random()
                ang = rng.uniform(0, math.tau)
                side = d.cross(Vector((0, 0, 1))).normalized()
                up = side.cross(d).normalized()
                out = (side * math.cos(ang) + up * math.sin(ang) * 0.8 + d.normalized() * 0.75).normalized()
                l = ln * rng.uniform(0.7, 1.1)
                w = out.cross(Vector((0, 0, 1)))
                w = (w.normalized() if w.length > 1e-3 else side) * 0.0042
                cm.face([p - w, p + w, p + w * 0.4 + out * l, p - w * 0.4 + out * l], jitter(rng.choice(green), rng, 0.2))

        for a, b in zip(stem[:-1], stem[1:]):
            needles(a, b, 520, 0.045)
        for k in range(26):
            t = 0.05 + 0.9 * k / 26
            sg = 1 if k % 2 else -1
            o = Vector((0, -0.49 + 0.96 * t, 0))
            ln = (0.46 * (1 - t) ** 0.8 + 0.05) * rng.uniform(0.85, 1.05)
            tip = o + Vector((sg * ln * 0.86, ln * 0.50, rng.uniform(-0.05, 0.03)))
            mid = o.lerp(tip, 0.5) + Vector((0, -0.012, 0))
            for a, b in ((o, mid), (mid, tip)):
                cm.stick(a, b, 0.005, 0.003, bark)
                needles(a, b, 560, 0.040)
            if ln > 0.2:
                for q in (0.35, 0.6, 0.8):
                    a = o.lerp(tip, q)
                    for s2 in (-1, 1):
                        b = a + Vector((sg * 0.10 * (0.6 + 0.4 * s2), 0.09 + 0.03 * -s2, 0)) * (1.2 - q)
                        needles(a, b, 560, 0.034)
        return cm

    if kind == "birch":
        greens = [srgb("#7d8f2f"), srgb("#93a03a"), srgb("#5f7d2b"), srgb("#a8a53a"), srgb("#6f8a32"), srgb("#c0a035")]
        n_main, leaf_len, leaf_w = 4, 0.062, 0.048
    else:
        greens = [srgb("#4e6b26"), srgb("#5d7a2c"), srgb("#426021"), srgb("#6e8431"), srgb("#80893a")]
        n_main, leaf_len, leaf_w = 5, 0.074, 0.064

    twigs = []
    for m in range(n_main):
        if kind == "birch":
            x0 = rng.uniform(-0.06, 0.06)
            sweep = (m / (n_main - 1) - 0.5) * 0.62 + rng.uniform(-0.06, 0.06)
            ln = rng.uniform(0.55, 0.96)
            pts = [Vector((x0 + sweep * (1 - (1 - t) ** 2.2), 0.49 - ln * t, rng.uniform(-0.05, 0.05) + 0.10 * math.sin(m * 2.1) * t)) for t in np.linspace(0, 1, 9)]
        else:
            ang = (m / (n_main - 1) - 0.5) * 1.25 + rng.uniform(-0.1, 0.1)
            ln = rng.uniform(0.45, 0.93)
            pts = [Vector((math.sin(ang) * ln * t, -0.48 + math.cos(ang) * ln * t - 0.10 * t * t * abs(ang), rng.uniform(-0.04, 0.04) + 0.08 * math.sin(m * 1.9) * t)) for t in np.linspace(0, 1, 9)]
        twigs.append((pts, 0.0065))
        for k in range(1, 8):
            for sg in (-1, 1):
                if rng.random() < 0.30:
                    continue
                a = pts[k]
                d = (pts[k + 1] - pts[k - 1]).normalized() if k < 8 else (pts[k] - pts[k - 1]).normalized()
                side = Vector((-d.y, d.x, 0)) * sg
                sl = rng.uniform(0.08, 0.30) * (1.1 - 0.5 * k / 8) * (1.0 if kind == "birch" else 0.62)
                sag = Vector((0, -0.5 if kind == "birch" else 0.1, 0))
                v = (d * 0.9 + side * rng.uniform(0.5, 1.0) + sag * 0.6 + Vector((0, 0, rng.uniform(-0.5, 0.5)))).normalized()
                sub = [a + v * sl * t + sag * 0.10 * sl * t * t for t in np.linspace(0, 1, 5)]
                twigs.append((sub, 0.0036))
    wood = bark if not bare else srgb("#5a4a42")
    for pts, r in twigs:
        for i, (a, b) in enumerate(zip(pts[:-1], pts[1:])):
            k0, k1 = 1 - 0.6 * i / len(pts), 1 - 0.6 * (i + 1) / len(pts)
            grow = 0.8 if bare else 1.0
            cm.stick(a, b, r * k0 * grow, r * k1 * grow, wood)
    if bare:
        # Finer bare shoots fill the crown a little, with buds.
        for pts, _ in list(twigs):
            for i in range(1, len(pts)):
                for _ in range(4):
                    a = pts[i]
                    d = (pts[i] - pts[i - 1]).normalized()
                    v = (d + Vector((rng.uniform(-0.9, 0.9), rng.uniform(-0.6, 0.4), rng.uniform(-0.4, 0.4)))).normalized()
                    cm.stick(a, a + v * rng.uniform(0.04, 0.11), 0.0026, 0.0016, jitter(wood, rng, 0.2))
        return cm

    for pts, r in twigs:
        for i in range(1, len(pts)):
            for _ in range(2 if rng.random() < 0.55 else 1):
                a = pts[i].lerp(pts[i - 1], rng.random())
                d = (pts[i] - pts[i - 1]).normalized()
                v = (d * 0.6 + Vector((rng.uniform(-1, 1), rng.uniform(-0.9, 0.5), rng.uniform(-0.5, 0.5)))).normalized()
                stalk = a + v * leaf_len * 0.45
                cm.stick(a, stalk, 0.0014, 0.0012, greens[0])
                nrm = (Vector((rng.uniform(-0.75, 0.75), rng.uniform(-0.5, 0.75), 1.0))).normalized()
                k = rng.uniform(0.75, 1.15)
                cm.leaf(stalk, v + Vector((0, -0.35, 0)), nrm, leaf_len * k, leaf_w * k, jitter(rng.choice(greens), rng, 0.16), "ovate" if kind == "birch" else "heart")
    return cm


def render_cards(tmp):
    reset()
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 24
    scene.cycles.use_denoising = False
    scene.render.film_transparent = True
    scene.render.resolution_x = scene.render.resolution_y = CELL
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.image_settings.color_depth = "16"
    scene.view_settings.view_transform = "Standard"
    cam = bpy.data.objects.new("cam", bpy.data.cameras.new("cam"))
    cam.data.type = "ORTHO"
    cam.data.ortho_scale = 1.0
    cam.location = (0, 0, 3)
    scene.collection.objects.link(cam)
    scene.camera = cam
    mats = card_materials()
    atlas_c = np.zeros((CELL * 2, CELL * 3, 4), np.float32)
    atlas_n = np.zeros((CELL * 2, CELL * 3, 4), np.float32)
    for ci, kind in enumerate(KINDS):
        for ri, bare in enumerate((False, True)):
            rng = random.Random(100 + ci * 10)
            if kind == "spruce" and bare:
                atlas_c[CELL:, ci * CELL : (ci + 1) * CELL] = atlas_c[:CELL, ci * CELL : (ci + 1) * CELL]
                atlas_n[CELL:, ci * CELL : (ci + 1) * CELL] = atlas_n[:CELL, ci * CELL : (ci + 1) * CELL]
                continue
            ob = build_twig(kind, bare, rng).finish("card", mats["leaf"])
            for which, atlas in (("leaf", atlas_c), ("normals", atlas_n)):
                ob.data.materials[0] = mats[which]
                scene.view_settings.view_transform = "Standard" if which == "leaf" else "Raw"
                path = os.path.join(tmp, f"{kind}_{ri}_{which}.png")
                scene.render.filepath = path
                bpy.ops.render.render(write_still=True)
                img = bpy.data.images.load(path)
                img.colorspace_settings.name = "Non-Color"
                img.alpha_mode = "CHANNEL_PACKED"
                px = np.array(img.pixels[:], np.float32).reshape(CELL, CELL, 4)[::-1]
                atlas[ri * CELL : (ri + 1) * CELL, ci * CELL : (ci + 1) * CELL] = px
            bpy.data.objects.remove(ob)
    # Spread leaf colour into the empty pixels so mip levels do not pick up dark fringes.
    import cv2

    def bleed(rgba):
        rgb, a = rgba[..., :3].copy(), rgba[..., 3]
        rgb /= 1.0
        w = (a > 0.5).astype(np.float32)
        acc, ws = rgb * w[..., None], w
        out = rgb * w[..., None]
        have = w.copy()
        for s in (2, 6, 18, 60):
            b = cv2.GaussianBlur(acc, (0, 0), s)
            bw = cv2.GaussianBlur(ws, (0, 0), s)
            fill = b / np.maximum(bw, 1e-5)[..., None]
            take = (1 - have) * (bw > 1e-3)
            out += fill * take[..., None]
            have = np.maximum(have, take)
        return out

    col = bleed(atlas_c)
    out = np.dstack([col[..., ::-1], atlas_c[..., 3]])
    cv2.imwrite(os.path.join(ROOT, "public", "textures", "foliage_col.webp"), (np.clip(out, 0, 1) * 255 + 0.5).astype(np.uint8), [cv2.IMWRITE_WEBP_QUALITY, 92])
    nor = bleed(atlas_n)
    cv2.imwrite(os.path.join(ROOT, "public", "textures", "foliage_nor.webp"), (np.clip(nor[..., ::-1], 0, 1) * 255 + 0.5).astype(np.uint8), [cv2.IMWRITE_WEBP_QUALITY, 85])


# ---------------------------------------------------------------------------------------------------
# Trees
# ---------------------------------------------------------------------------------------------------
class TreeMesh:
    """Material 0 = bark, 1 = leaf cards. Colour: r = how deep inside the crown (0 dark .. 1 outside), g = sway."""

    def __init__(self):
        self.bm = bmesh.new()
        self.uv = self.bm.loops.layers.uv.new("UVMap")
        self.col = self.bm.loops.layers.color.new("Col")
        self.normals = []

    def tube(self, pts, radii, segs, sway):
        rings = []
        length = 0.0
        frame = None
        for i, p in enumerate(pts):
            d = (pts[min(i + 1, len(pts) - 1)] - pts[max(i - 1, 0)]).normalized()
            if frame is None:
                frame = d.orthogonal().normalized()
            frame = (frame - d * frame.dot(d)).normalized()
            side = d.cross(frame)
            if i:
                length += (p - pts[i - 1]).length
            ring = []
            for k in range(segs + 1):
                a = math.tau * k / segs
                n = frame * math.cos(a) + side * math.sin(a)
                ring.append((self.bm.verts.new(p + n * radii[i]), n, k / segs, length))
            rings.append((ring, sway[i]))
        for (r0, s0), (r1, s1) in zip(rings[:-1], rings[1:]):
            for k in range(segs):
                quad = (r0[k], r0[k + 1], r1[k + 1], r1[k])
                f = self.bm.faces.new([q[0] for q in quad])
                f.material_index = 0
                f.smooth = True
                for lp, q, sw in zip(f.loops, quad, (s0, s0, s1, s1)):
                    lp[self.uv].uv = (q[2], q[3] / 2.0)
                    lp[self.col] = (1, sw, 0, 1)
                    self.normals.append(q[1])

    def card(self, kind_i, hang, out, size, centre, depth, sway, soft, flip):
        """hang: attachment point; out: direction the twig runs; soft: crown centre used for the shading normal."""
        d = out.normalized()
        side = d.cross(centre).normalized() if d.cross(centre).length > 1e-3 else d.orthogonal().normalized()
        w = side * size * 0.5
        p = [hang - w, hang + w, hang + w + d * size, hang - w + d * size]
        u0, u1 = (kind_i + 0.004) / 3, (kind_i + 0.996) / 3
        if flip:
            u0, u1 = u1, u0
        # Birch hangs from the top edge of its picture; the others grow from the bottom edge.
        vb, vt = (0.998, 0.502) if kind_i == 0 else (0.502, 0.998)
        uvs = [(u0, vb), (u1, vb), (u1, vt), (u0, vt)]
        f = self.bm.faces.new([self.bm.verts.new(q) for q in p])
        f.material_index = 1
        for lp, uv, q, tip in zip(f.loops, uvs, p, (0, 0, 1, 1)):
            lp[self.uv].uv = uv
            lp[self.col] = (depth, min(1, sway + 0.25 * tip), 0, 1)
            n = (q - soft).normalized() * 0.85 + Vector((0, 0, 0.35))
            self.normals.append(n.normalized())

    def finish(self, name, mats):
        me = bpy.data.meshes.new(name)
        self.bm.to_mesh(me)
        self.bm.free()
        for m in mats:
            me.materials.append(m)
        me.normals_split_custom_set([tuple(n) for n in self.normals])
        ob = bpy.data.objects.new(name, me)
        bpy.context.scene.collection.objects.link(ob)
        print(f"[Tree] {name}: {sum(len(p.vertices) - 2 for p in me.polygons)} tris")
        return ob


def bend(p0, d0, length, n, rng, wobble, pull):
    """Polyline from p0 heading d0, wandering a little and pulled towards `pull` (gravity or light)."""
    pts = [p0.copy()]
    d = d0.normalized()
    for _ in range(n):
        d = (d + Vector((rng.gauss(0, wobble), rng.gauss(0, wobble), rng.gauss(0, wobble))) + pull / n).normalized()
        pts.append(pts[-1] + d * length / n)
    return pts


def make_broadleaf(kind_i, seed, lod, mats):
    rng = random.Random(seed)
    birch = kind_i == 0
    t = TreeMesh()
    height = 12.6 if birch else 10.8
    trunk_r = 0.17 if birch else 0.24
    trunk = bend(Vector((0, 0, -0.4)), Vector((0, 0, 1)), height * 0.94, 9, rng, 0.035, Vector((0, 0, 0.3)))
    tr = [trunk_r * (1.35 if i == 0 else 1) * (1 - 0.90 * i / 9) for i in range(10)]
    t.tube(trunk, tr, 9 if lod == 0 else 5, [0.35 * (i / 9) ** 2 for i in range(10)])
    crown_c = Vector((0, 0, height * (0.62 if birch else 0.60)))
    tips = []  # (point, direction, twig size, sway)

    def along(pts, f):
        x = f * (len(pts) - 1)
        i = min(int(x), len(pts) - 2)
        return pts[i].lerp(pts[i + 1], x - i), (pts[i + 1] - pts[i]).normalized()

    n_limb = 26 if birch else 24
    ang = rng.uniform(0, math.tau)
    for k in range(n_limb):
        f = (0.24 if birch else 0.21) + 0.74 * (k / (n_limb - 1)) ** 0.92
        p, td = along(trunk, f)
        ang += 2.399 + rng.uniform(-0.35, 0.35)
        outd = Vector((math.cos(ang), math.sin(ang), 0))
        rel = (f - 0.24) / 0.74
        if birch:
            reach = (0.75 + 2.2 * math.sin(math.pi * min(1, 0.28 + rel * 0.80)) ** 1.1) * rng.uniform(0.78, 1.15)
            d0 = outd * 0.75 + Vector((0, 0, 0.9 + 0.5 * rel))
            pull = Vector((0, 0, -0.75))
        else:
            reach = (1.2 + 3.1 * math.sin(math.pi * (0.24 + 0.68 * rel)) ** 0.9) * rng.uniform(0.82, 1.1)
            d0 = outd + Vector((0, 0, 0.35 + 1.0 * rel))
            pull = Vector((0, 0, 0.15))
        limb = bend(p, d0, reach, 5, rng, 0.10, pull)
        r0 = trunk_r * (0.42 - 0.24 * rel)
        sw = [0.25 + 0.5 * i / 5 for i in range(6)]
        if lod == 0 or k % 2 == 0:
            t.tube(limb, [max(0.010, r0 * (1 - 0.82 * i / 5)) for i in range(6)], 5 if lod == 0 else 3, sw)
        n_sub = 8 if birch else 9
        for j in range(n_sub):
            g = 0.24 + 0.76 * j / (n_sub - 1)
            q, ld = along(limb, g)
            sd = (ld * 0.7 + Vector((rng.gauss(0, 0.8), rng.gauss(0, 0.8), rng.gauss(0.1, 0.45)))).normalized()
            sl = reach * (0.34 if birch else 0.30) * rng.uniform(0.6, 1.15)
            sub = bend(q, sd, sl, 3, rng, 0.16, Vector((0, 0, -0.55 if birch else 0.0)))
            if lod == 0:
                t.tube(sub, [max(0.006, r0 * 0.30 * (1 - 0.7 * i / 3)) for i in range(4)], 3, [0.5, 0.6, 0.7, 0.8])
            for a, b, w in ((2, 3, 0.8), (1, 2, 0.65), (0, 1, 0.6)):
                for _ in range(2 if birch else 3):
                    js = 0.13 if birch else 0.27
                    m = sub[a].lerp(sub[b], rng.random()) + Vector((rng.gauss(0, js), rng.gauss(0, js), rng.gauss(0, js)))
                    tips.append((m, (sub[b] - sub[a]).normalized(), w))
    top = trunk[-1]
    for _ in range(12):
        tips.append((top - Vector((0, 0, rng.random() * 0.9)), Vector((rng.gauss(0, 0.6), rng.gauss(0, 0.6), 0.6)).normalized(), 0.8))

    keep = 1.0 if lod == 0 else 0.30
    size = 0.80 if birch else 0.74
    if lod:
        size *= 1.55
    zs = [p.z for p, _, _ in tips]
    zmin, zmax = min(zs), max(zs)
    rmax = max(math.hypot(p.x, p.y) for p, _, _ in tips)
    for i, (p, d, sway) in enumerate(tips):
        if rng.random() > keep:
            continue
        rad = math.hypot(p.x, p.y) / rmax
        hz = (p.z - zmin) / (zmax - zmin)
        shell = max(rad, abs(hz * 2 - 1))
        depth = 0.42 + 0.58 * min(1, shell ** 1.3 * 0.75 + hz * 0.35)
        if birch:
            out = Vector((d.x * 0.45, d.y * 0.45, -1.0 + 0.4 * rng.random()))
            s = size * rng.uniform(0.75, 1.25)
        else:
            out = (d + Vector((rng.gauss(0, 0.5), rng.gauss(0, 0.5), rng.gauss(0, 0.4)))).normalized()
            s = size * rng.uniform(0.8, 1.2)
        spin = Vector((rng.gauss(0, 1), rng.gauss(0, 1), rng.gauss(0, 0.4)))
        t.card(kind_i, p - out * s * 0.12, out, s, spin, depth, sway, crown_c, rng.random() < 0.5)
    return t.finish(f"Tree_{KINDS[kind_i]}{seed % 10}_LOD{lod}", mats)


def make_spruce(seed, lod, mats):
    rng = random.Random(seed)
    t = TreeMesh()
    height = 12.5
    trunk = [Vector((0, 0, -0.4)), Vector((0.02, 0, height * 0.33)), Vector((-0.02, 0.02, height * 0.66)), Vector((0, 0, height))]
    t.tube(trunk, [0.20, 0.14, 0.08, 0.015], 7 if lod == 0 else 4, [0, 0.05, 0.12, 0.25])
    n_whorl = 25 if lod == 0 else 13
    for k in range(n_whorl):
        f = k / (n_whorl - 1)
        z = 0.9 + (height - 1.1) * f ** 0.92
        reach = (2.55 * (1 - f) ** 0.85 + 0.20) * rng.uniform(0.92, 1.06)
        n = max(4, int((9 if lod == 0 else 7) * (1 - f * 0.45)))
        a0 = rng.uniform(0, math.tau)
        for j in range(n):
            a = a0 + math.tau * j / n + rng.uniform(-0.2, 0.2)
            o = Vector((math.cos(a), math.sin(a), 0))
            droop = -0.42 + 0.85 * f + rng.uniform(-0.1, 0.1)
            d = (o + Vector((0, 0, droop))).normalized()
            r = reach * rng.uniform(0.85, 1.12)
            up = Vector((o.y, -o.x, 0)) * rng.uniform(-0.35, 0.35) + Vector((0, 0, 1))
            depth = 0.55 + 0.45 * f
            t.card(2, Vector((0, 0, z)) + o * 0.05, d, r * 1.05, up, depth, 0.15 + 0.3 * f, Vector((0, 0, z - 1.6)), rng.random() < 0.5)
    for a in (0, 1.05, 2.1):
        t.card(2, Vector((0, 0, height - 0.75)), Vector((0, 0, 1)), 0.95, Vector((math.cos(a), math.sin(a), 0)), 1.0, 0.4, Vector((0, 0, height - 2)), False)
    return t.finish(f"Tree_spruce{seed % 10}_LOD{lod}", mats)


def build_trees():
    reset()
    mats = []
    for n in ("Mat_Bark", "Mat_LeafCard"):
        m = bpy.data.materials.new(n)
        m.use_nodes = True
        mats.append(m)
    for lod in (0, 1):
        for seed in (20, 21):
            make_broadleaf(0, seed, lod, mats)
        for seed in (30, 31):
            make_broadleaf(1, seed, lod, mats)
        make_spruce(40, lod, mats)
    bpy.ops.export_scene.gltf(
        filepath=os.path.join(ROOT, "public", "models", "oulu_trees.glb"),
        export_format="GLB",
        export_yup=True,
        export_apply=True,
        export_vertex_color="ACTIVE",
        export_all_vertex_colors=True,
    )


if __name__ == "__main__":
    if "--trees-only" not in sys.argv:
        with tempfile.TemporaryDirectory() as tmp:
            render_cards(tmp)
    build_trees()
