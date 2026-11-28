"""
Headless Blender 5.2 script to build a showcase photorealistic Porsche 911 (992 GT3)
oriented +Y forward, Z up, tire contact patches resting cleanly at Z = 0.0.

Proportions:
  - Length: 4.57 m  (Y in [-2.285, +2.285])
  - Width:  1.88 m  body (X in [-0.94, +0.94]), sleek sculpted side mirrors
  - Height: 1.28 m  (Z in [0.00, 1.28])
  - Wheel centers: (±0.79, ±1.23, 0.34), radius 0.34 m

Outputs:
  - blender/scenes/porsche_911.blend
  - public/models/porsche_911.glb

Optional preview render (for visual inspection only):
  blender --background --python blender/build_porsche911.py -- --preview <out_dir>
"""

import math
import os
import sys
import bpy
import bmesh
from mathutils import Vector, Matrix, Euler
from mathutils.bvhtree import BVHTree

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, ".."))
SCENES_DIR = os.path.join(PROJECT_ROOT, "blender", "scenes")
MODELS_DIR = os.path.join(PROJECT_ROOT, "public", "models")
os.makedirs(SCENES_DIR, exist_ok=True)
os.makedirs(MODELS_DIR, exist_ok=True)


# ---------------------------------------------------------------------------
# Helpers: Color, Materials, Procedural Plate Texture, BMesh utilities
# ---------------------------------------------------------------------------

def srgb_to_linear_channel(c):
    if c <= 0.04045:
        return c / 12.92
    return ((c + 0.055) / 1.055) ** 2.4


def hex_to_linear(hex_str):
    h = hex_str.lstrip("#")
    r = int(h[0:2], 16) / 255.0
    g = int(h[2:4], 16) / 255.0
    b = int(h[4:6], 16) / 255.0
    return (
        srgb_to_linear_channel(r),
        srgb_to_linear_channel(g),
        srgb_to_linear_channel(b),
    )


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def make_mat(
    name,
    base_color,
    roughness=0.4,
    metallic=0.0,
    coat=0.0,
    coat_rough=0.08,
    emission=None,
    emission_strength=0.0,
    specular=0.5,
    alpha=1.0,
):
    if name in bpy.data.materials:
        return bpy.data.materials[name]
    mat = bpy.data.materials.new(name=name)
    if not mat.use_nodes:
        mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*base_color, 1.0)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Specular IOR Level" in bsdf.inputs:
        bsdf.inputs["Specular IOR Level"].default_value = specular
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat
    if "Coat Roughness" in bsdf.inputs:
        bsdf.inputs["Coat Roughness"].default_value = coat_rough
    if emission is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = (*emission, 1.0)
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    if alpha < 1.0:
        bsdf.inputs["Alpha"].default_value = alpha
        if hasattr(mat, "blend_method"):
            mat.blend_method = "BLEND"
    return mat


def make_license_plate_material(name="Mat_LicensePlate"):
    """Create a crisp EU/Finnish 'GP OULU' license plate material with packed procedural texture."""
    if name in bpy.data.materials:
        return bpy.data.materials[name]

    w, h = 512, 128
    img = bpy.data.images.new("Tex_Plate_GPOULU", width=w, height=h, alpha=False)
    px = [0.94, 0.94, 0.93, 1.0] * (w * h)

    def set_rect(x0, y0, x1, y1, col):
        r, g, b = col
        for py_top in range(max(0, int(y0)), min(h, int(y1))):
            py = h - 1 - py_top
            row_off = py * w * 4
            for px_x in range(max(0, int(x0)), min(w, int(x1))):
                idx = row_off + px_x * 4
                px[idx] = r
                px[idx + 1] = g
                px[idx + 2] = b
                px[idx + 3] = 1.0

    def draw_capsule(x0, y0, x1, y1, rad, col):
        r, g, b = col
        dx, dy = x1 - x0, y1 - y0
        l2 = dx * dx + dy * dy
        min_x = max(0, int(min(x0, x1) - rad - 1))
        max_x = min(w, int(max(x0, x1) + rad + 2))
        min_y = max(0, int(min(y0, y1) - rad - 1))
        max_y = min(h, int(max(y0, y1) + rad + 2))
        for py_top in range(min_y, max_y):
            py = h - 1 - py_top
            row_off = py * w * 4
            for px_x in range(min_x, max_x):
                t = 0.0 if l2 < 1e-6 else max(0.0, min(1.0, ((px_x - x0) * dx + (py_top - y0) * dy) / l2))
                cx = x0 + t * dx
                cy = y0 + t * dy
                if math.hypot(px_x - cx, py_top - cy) <= rad:
                    idx = row_off + px_x * 4
                    px[idx] = r
                    px[idx + 1] = g
                    px[idx + 2] = b
                    px[idx + 3] = 1.0

    def draw_arc(cx, cy, rx, ry, a0_deg, a1_deg, thick, col):
        steps = 28
        pts = [
            (cx + math.cos(math.radians(lerp(a0_deg, a1_deg, s / steps))) * rx,
             cy + math.sin(math.radians(lerp(a0_deg, a1_deg, s / steps))) * ry)
            for s in range(steps + 1)
        ]
        for p0, p1 in zip(pts[:-1], pts[1:]):
            draw_capsule(p0[0], p0[1], p1[0], p1[1], thick, col)

    border = (0.04, 0.04, 0.04)
    set_rect(0, 0, w, 6, border)
    set_rect(0, h - 6, w, h, border)
    set_rect(0, 0, 6, h, border)
    set_rect(w - 6, 0, w, h, border)

    eu_blue = (0.015, 0.075, 0.42)
    set_rect(6, 6, 66, h - 6, eu_blue)

    gold = (0.95, 0.80, 0.05)
    for k in range(12):
        ang = k * (math.tau / 12.0)
        sx = 36 + math.cos(ang) * 14
        sy = 40 + math.sin(ang) * 14
        set_rect(sx - 2, sy - 2, sx + 2, sy + 2, gold)

    white = (0.96, 0.96, 0.96)
    draw_capsule(17, 86, 17, 108, 2.0, white)
    draw_capsule(17, 86, 26, 86, 2.0, white)
    draw_capsule(17, 96, 24, 96, 2.0, white)
    draw_capsule(35, 86, 35, 108, 2.0, white)
    draw_capsule(44, 86, 44, 108, 2.0, white)
    draw_capsule(44, 86, 55, 108, 2.0, white)
    draw_capsule(55, 86, 55, 108, 2.0, white)

    ink = (0.025, 0.025, 0.030)
    t = 5.2
    y_top, y_bot = 28.0, 100.0
    # G
    draw_arc(124, 64, 21, 36, 25, 325, t, ink)
    draw_capsule(126, 66, 145, 66, t, ink)
    draw_capsule(145, 66, 145, 96, t, ink)
    # P
    draw_capsule(170, y_top, 170, y_bot, t, ink)
    draw_capsule(170, y_top, 192, y_top, t, ink)
    draw_capsule(170, 66, 192, 66, t, ink)
    draw_arc(192, 47, 17, 19, -90, 90, t, ink)
    # O
    draw_arc(270, 64, 21, 36, 0, 360, t, ink)
    # U
    draw_capsule(316, y_top, 316, 78, t, ink)
    draw_capsule(356, y_top, 356, 78, t, ink)
    draw_arc(336, 78, 20, 22, 0, 180, t, ink)
    # L
    draw_capsule(382, y_top, 382, y_bot, t, ink)
    draw_capsule(382, y_bot, 414, y_bot, t, ink)
    # U
    draw_capsule(434, y_top, 434, 78, t, ink)
    draw_capsule(474, y_top, 474, 78, t, ink)
    draw_arc(454, 78, 20, 22, 0, 180, t, ink)

    img.pixels.foreach_set(px)
    img.pack()

    mat = bpy.data.materials.new(name=name)
    if not mat.use_nodes:
        mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    tex_node = nt.nodes.new("ShaderNodeTexImage")
    tex_node.image = img
    nt.links.new(tex_node.outputs["Color"], bsdf.inputs["Base Color"])
    bsdf.inputs["Roughness"].default_value = 0.28
    bsdf.inputs["Metallic"].default_value = 0.08
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = 0.45
        bsdf.inputs["Coat Roughness"].default_value = 0.12
    return mat


def get_crease_layer(bm):
    layer = bm.edges.layers.float.get("crease_edge")
    if layer is None:
        layer = bm.edges.layers.float.new("crease_edge")
    return layer


def crease_edge(bm, v1, v2, value=1.0):
    layer = get_crease_layer(bm)
    e = bm.edges.get((v1, v2))
    if e is not None:
        e[layer] = max(e[layer], value)


def create_obj(name, bm, mat_list, smooth=True, loc=(0, 0, 0), auto_recalc=True):
    if auto_recalc:
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    mesh.polygons.foreach_set("use_smooth", [smooth] * len(mesh.polygons))
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = loc
    bpy.context.scene.collection.objects.link(obj)
    for m in mat_list:
        obj.data.materials.append(m)
    return obj


def add_box(bm, mat_idx, center, size, rot_euler=(0, 0, 0), bevel=0.0):
    res = bmesh.ops.create_cube(bm, size=1.0)
    verts = res["verts"]
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    m = Matrix.Translation(center) @ rot_m @ Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    bmesh.ops.transform(bm, matrix=m, verts=verts)
    edges = set()
    for v in verts:
        for f in v.link_faces:
            f.material_index = mat_idx
        for e in v.link_edges:
            edges.add(e)
    if bevel > 0.0:
        b_res = bmesh.ops.bevel(
            bm,
            geom=list(edges),
            offset=bevel,
            segments=1,
            affect="EDGES",
            clamp_overlap=True,
        )
        for f in b_res["faces"]:
            f.material_index = mat_idx
    return verts


def add_cyl(bm, mat_idx, center, r1, r2, depth, segs=20, rot_euler=(0, 0, 0), cap=True):
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=cap,
        cap_tris=False,
        segments=segs,
        radius1=r1,
        radius2=r2,
        depth=depth,
    )
    rot_m = Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    m = Matrix.Translation(center) @ rot_m
    bmesh.ops.transform(bm, matrix=m, verts=res["verts"])
    for v in res["verts"]:
        for f in v.link_faces:
            f.material_index = mat_idx
    return res["verts"]


def add_loft_tube(
    bm,
    mat_idx,
    rings_pts,
    closed_u=False,
    closed_v=True,
    cap_start=False,
    cap_end=False,
    mat_fn=None,
):
    rings = [[bm.verts.new(p) for p in ring] for ring in rings_pts]
    n_r = len(rings)
    n_p = len(rings[0])
    u_count = n_r if closed_u else n_r - 1
    v_count = n_p if closed_v else n_p - 1
    faces = []
    for i in range(u_count):
        r0 = rings[i]
        r1 = rings[(i + 1) % n_r]
        for j in range(v_count):
            jn = (j + 1) % n_p
            try:
                f = bm.faces.new((r0[j], r1[j], r1[jn], r0[jn]))
                f.material_index = mat_fn(i, j) if mat_fn else mat_idx
                faces.append(f)
            except ValueError:
                pass
    if cap_start:
        try:
            f = bm.faces.new(list(reversed(rings[0])))
            f.material_index = mat_idx
            faces.append(f)
        except ValueError:
            pass
    if cap_end:
        try:
            f = bm.faces.new(rings[-1])
            f.material_index = mat_idx
            faces.append(f)
        except ValueError:
            pass
    return rings, faces


def lerp(a, b, t):
    return a + (b - a) * t


def eval_piecewise(y, pts):
    """Smooth Catmull-Rom Hermite interpolation along sorted (y, val) knots."""
    if y <= pts[0][0]:
        return pts[0][1]
    if y >= pts[-1][0]:
        return pts[-1][1]
    for i in range(len(pts) - 1):
        y0, v0 = pts[i]
        y1, v1 = pts[i + 1]
        if y0 <= y <= y1:
            t = (y - y0) / (y1 - y0)
            if i > 0:
                m0 = (v1 - pts[i - 1][1]) / (y1 - pts[i - 1][0]) * (y1 - y0)
            else:
                m0 = v1 - v0
            if i + 2 < len(pts):
                m1 = (pts[i + 2][1] - v0) / (pts[i + 2][0] - y0) * (y1 - y0)
            else:
                m1 = v1 - v0
            t2 = t * t
            t3 = t2 * t
            h00 = 2 * t3 - 3 * t2 + 1
            h10 = t3 - 2 * t2 + t
            h01 = -2 * t3 + 3 * t2
            h11 = t3 - t2
            return h00 * v0 + h10 * m0 + h01 * v1 + h11 * m1
    return pts[-1][1]


# ---------------------------------------------------------------------------
# 1. Analytical 992 GT3 Sculpting Profiles (Right Half X >= 0)
# ---------------------------------------------------------------------------
# Exact proportions:
#   Length: 4.57 m  (Y in [-2.285, +2.285])
#   Width:  1.88 m  body (X in [-0.940, +0.940])
#   Height: 1.28 m  (roof peak = 1.275..1.280 m post-Subsurf)

KNOTS_SILL_Z = [
    (-2.22, 0.270),
    (-2.05, 0.212),
    (-1.72, 0.160),
    (-1.23, 0.146),
    (-0.75, 0.138),
    ( 0.00, 0.134),
    ( 0.75, 0.136),
    ( 1.23, 0.144),
    ( 1.72, 0.148),
    ( 2.08, 0.144),
    ( 2.22, 0.148),
]

KNOTS_SILL_X = [
    (-2.22, 0.730),
    (-2.04, 0.832),
    (-1.72, 0.882),
    (-1.23, 0.902),
    (-0.78, 0.858),
    ( 0.00, 0.848),
    ( 0.78, 0.854),
    ( 1.23, 0.882),
    ( 1.72, 0.848),
    ( 2.06, 0.785),
    ( 2.22, 0.700),
]

# Muscular 992 widebody rear haunches (exact 1.88 m width!) + tucked door waist
KNOTS_FLANK_X = [
    (-2.22, 0.785),
    (-2.04, 0.876),
    (-1.72, 0.920),
    (-1.42, 0.933),
    (-1.23, 0.933),
    (-0.92, 0.902),
    (-0.55, 0.858),
    ( 0.00, 0.848),
    ( 0.58, 0.860),
    ( 0.95, 0.896),
    ( 1.23, 0.910),
    ( 1.54, 0.892),
    ( 1.86, 0.858),  # Proud wider front fender barrels around headlights!
    ( 2.08, 0.798),
    ( 2.22, 0.715),  # Crisp 992 bumper cheek width (not pointy torpedo!)
]

# Beltline / fender shoulder Z
KNOTS_BELT_Z = [
    (-2.22, 0.780),
    (-2.10, 0.845),
    (-1.82, 0.896),
    (-1.45, 0.916),
    (-1.23, 0.916),
    (-0.82, 0.898),
    (-0.35, 0.864),
    ( 0.25, 0.830),
    ( 0.78, 0.808),
    ( 1.23, 0.800),  # High proud front fender barrel above tire!
    ( 1.65, 0.742),  # High headlight barrel shoulder!
    ( 1.92, 0.630),  # Headlight front brow
    ( 2.10, 0.488),
    ( 2.22, 0.390),  # Crisp front bumper nose ledge (not droopy!)
]

# Beltline outer X
KNOTS_BELT_X = [
    (-2.22, 0.762),
    (-2.04, 0.852),
    (-1.72, 0.896),
    (-1.23, 0.906),
    (-0.75, 0.856),
    ( 0.00, 0.822),
    ( 0.75, 0.836),
    ( 1.23, 0.870),
    ( 1.66, 0.844),  # Wide muscular front fender barrel
    ( 1.96, 0.785),
    ( 2.12, 0.720),
    ( 2.22, 0.640),
]

# Raised Front Fender Crown / Rear Haunch Shoulder X
KNOTS_CREST_X = [
    (-2.22, 0.610),
    (-2.04, 0.675),
    (-1.62, 0.692),
    (-1.23, 0.702),
    (-0.72, 0.688),
    ( 0.00, 0.672),
    ( 0.75, 0.675),
    ( 1.23, 0.680),  # Iconic raised 911 fender ridge
    ( 1.68, 0.655),  # Headlight barrel peak X
    ( 1.96, 0.615),  # Keeps outer fender proud around headlight!
    ( 2.12, 0.560),
    ( 2.22, 0.500),
]

# Raised Front Fender Crown Z (Stands PROUDLY 10-12 cm ABOVE the lower recessed frunk hood!)
KNOTS_CREST_Z = [
    (-2.22, 0.820),
    (-2.12, 0.928),  # Sharp 992 GT3 ducktail lip!
    (-1.95, 0.892),
    (-1.60, 0.935),
    (-1.23, 0.946),
    (-0.72, 0.905),
    ( 0.00, 0.846),
    ( 0.75, 0.808),
    ( 1.23, 0.826),  # Proud raised 992 fender crown (+11 cm above frunk!)
    ( 1.68, 0.768),  # Tall frog-eye headlight barrel!
    ( 1.94, 0.645),  # Drops cleanly down in front of headlight lens
    ( 2.11, 0.495),
    ( 2.22, 0.400),
]

# Centerline roof / fastback / LOWER FLAT RECESSED FRUNK HOOD Z!
KNOTS_HOOD_Z = [
    (-2.22, 0.824),
    (-2.12, 0.940),  # Sharp upturned 992 GT3 ducktail lip!
    (-1.94, 0.885),  # Recessed engine decklid louver bay
    (-1.56, 0.935),  # Rear glass meets decklid
    (-1.23, 1.052),  # Sweeping fastback rear glass
    (-0.82, 1.196),  # Sleek fastback C-pillar arc
    (-0.42, 1.274),
    (-0.12, 1.294),  # Sleek lowered roof crown -> 1.276 m post-Subsurf!
    ( 0.22, 1.225),
    ( 0.44, 1.138),  # Sleeker lower raked windshield header
    ( 0.92, 0.772),  # Low cowl base (raked 28 deg windshield!)
    ( 1.23, 0.692),  # LOWER FLAT RECESSED FRUNK VALLEY (13.4 cm below fender crown!)
    ( 1.62, 0.590),  # Flat planar frunk slope (NOT convex bulbous!)
    ( 1.94, 0.495),  # Wide GT3 hood vent sits recessed right here (1.82..2.02)!
    ( 2.11, 0.435),  # Crisp 992 horizontal frunk nose edge!
    ( 2.22, 0.398),  # Horizontal nose ledge above recessed radiator mouth!
]

# Roof rail / teardrop cabin upper X (more tumblehome -> sleeker 911 greenhouse!)
KNOTS_ROOF_X = [
    (-2.22, 0.450),
    (-2.04, 0.485),
    (-1.56, 0.505),
    (-1.23, 0.525),
    (-0.82, 0.542),
    (-0.42, 0.548),
    (-0.12, 0.540),  # Sleeker tucked 911 cabin tumblehome
    ( 0.22, 0.518),
    ( 0.44, 0.495),  # Sleek narrow A-pillar top
    ( 0.92, 0.595),  # Cowl A-pillar base
    ( 1.23, 0.465),  # Crisp recessed frunk lid edge!
    ( 1.65, 0.455),  # Wide flat frunk hood panel!
    ( 1.96, 0.435),
    ( 2.12, 0.410),
    ( 2.22, 0.380),
]

# Roof rail / inner frunk lid edge Z
KNOTS_ROOF_Z = [
    (-2.22, 0.822),
    (-2.12, 0.935),  # Sharp ducktail lip
    (-1.94, 0.886),
    (-1.56, 0.932),
    (-1.23, 1.038),
    (-0.82, 1.170),
    (-0.42, 1.242),
    (-0.12, 1.256),  # Sleek roof rail
    ( 0.22, 1.196),
    ( 0.44, 1.114),  # A-pillar top
    ( 0.92, 0.776),  # Cowl edge
    ( 1.23, 0.700),  # Flat frunk lid edge (stays low right up to fender valley!)
    ( 1.62, 0.598),  # Flat frunk lid edge
    ( 1.94, 0.502),
    ( 2.11, 0.440),
    ( 2.22, 0.400),
]


def build_body_and_greenhouse(mats):
    """
    Sculpted Porsche 911 (992 GT3) body shell:
      - Raised outer front fender barrels flanking a lower, flatter recessed central frunk hood
      - Physically carved wide GT3 front hood vent recess just behind the front bumper line
      - Deep circular wheel-arch cutouts with flared rolled fender lips & concave lower door scallop
      - Sleek lower teardrop greenhouse w/ raked windshield, tapered C-pillar & zero center seam
      - Sharp upturned ducktail lip + carved trapezoidal 'GP OULU' plate recess + rear corner air-curtain outlets
      - Deep recessed full-width black front GT3 radiator mouth beneath crisp horizontal nose ledge
    """
    R_REAR = 0.405
    R_FRONT = 0.408
    YC_REAR = -1.23
    YC_FRONT = 1.23
    ZC_WHEEL = 0.34

    arch_top_degs = [150.0, 130.0, 110.0, 90.0, 70.0, 50.0, 30.0]

    def arch_y(yc, rad, deg):
        return yc + rad * math.cos(math.radians(deg))

    def arch_z(zc, rad, deg):
        return zc + rad * math.sin(math.radians(deg))

    ys = (
        [-2.22, -2.12, -1.96, -1.74]
        + [arch_y(YC_REAR, R_REAR, d) for d in arch_top_degs]
        + [-0.72, -0.42, -0.12, 0.22, 0.44, 0.72]
        + [arch_y(YC_FRONT, R_FRONT, d) for d in arch_top_degs]
        + [1.74, 1.92, 2.02, 2.12, 2.22]
    )

    REAR_ARCH_START = 4
    REAR_ARCH_END = 10
    FRONT_ARCH_START = 17
    FRONT_ARCH_END = 23

    n_cols = len(ys)
    n_rows = 9

    bm = bmesh.new()
    get_crease_layer(bm)
    grid = [[None] * n_rows for _ in range(n_cols)]

    for i, y in enumerate(ys):
        sill_z = eval_piecewise(y, KNOTS_SILL_Z)
        sill_x = eval_piecewise(y, KNOTS_SILL_X)
        flank_x = eval_piecewise(y, KNOTS_FLANK_X)
        belt_z = eval_piecewise(y, KNOTS_BELT_Z)
        belt_x = eval_piecewise(y, KNOTS_BELT_X)
        crest_x = eval_piecewise(y, KNOTS_CREST_X)
        crest_z = eval_piecewise(y, KNOTS_CREST_Z)
        roof_x = eval_piecewise(y, KNOTS_ROOF_X)
        roof_z = eval_piecewise(y, KNOTS_ROOF_Z)
        hood_z = eval_piecewise(y, KNOTS_HOOD_Z)

        # Athletic concave lower-door / rocker scallop between front & rear wheel arches!
        door_t = 0.0
        if -0.78 < y < 0.78:
            door_t = math.cos((y / 0.78) * (math.pi * 0.5)) ** 1.4
        lower_flank_x = lerp(sill_x, flank_x, 0.72) - 0.032 * door_t

        # Between fender crest (k=5) and frunk edge (k=7), shape crisp hood valley in front!
        if y > 1.05:
            # Steep inner fender valley drop into flat frunk lid!
            k6_x = lerp(crest_x, roof_x, 0.62)
            k6_z = lerp(crest_z, roof_z, 0.76)
        else:
            k6_x = lerp(crest_x, roof_x, 0.52)
            k6_z = lerp(crest_z, roof_z, 0.54) + 0.012

        pts = [
            (sill_x,                        y, sill_z),                      # 0 sill bottom
            (lower_flank_x,                 y, lerp(sill_z, belt_z, 0.26)),  # 1 concave lower door / flank
            (flank_x,                       y, lerp(sill_z, belt_z, 0.56)),  # 2 muscular mid flank
            (lerp(flank_x, belt_x, 0.65),   y, lerp(sill_z, belt_z, 0.80)),  # 3 upper flank
            (belt_x,                        y, belt_z),                      # 4 beltline
            (crest_x,                       y, crest_z),                     # 5 raised fender crown / window sill
            (k6_x,                          y, k6_z),                        # 6 greenhouse glass mid / fender valley
            (roof_x,                        y, roof_z),                      # 7 roof rail / frunk lid edge
            (0.0,                           y, hood_z),                      # 8 centerline X=0
        ]

        # Circular wheel-arch boundary + muscular flared GT3 arch lips!
        if REAR_ARCH_START <= i <= REAR_ARCH_END:
            c = i - REAR_ARCH_START
            deg = arch_top_degs[c]
            az = arch_z(ZC_WHEEL, R_REAR, deg)
            ay = arch_y(YC_REAR, R_REAR, deg)
            flare_x = flank_x + 0.024 * math.sin(math.radians(deg))
            pts[2] = (flare_x, ay, az)
            pts[3] = (
                lerp(flare_x, belt_x, 0.38),
                lerp(ay, y, 0.30),
                max(az + 0.052, lerp(az, belt_z, 0.44)),
            )
            if c == 0:
                pts[0] = (sill_x + 0.020, arch_y(YC_REAR, R_REAR, 210.0), max(sill_z, arch_z(ZC_WHEEL, R_REAR, 210.0)))
                pts[1] = (flare_x + 0.008, arch_y(YC_REAR, R_REAR, 180.0), ZC_WHEEL)
            elif c == 6:
                pts[0] = (sill_x + 0.020, arch_y(YC_REAR, R_REAR, -30.0), max(sill_z, arch_z(ZC_WHEEL, R_REAR, -30.0)))
                pts[1] = (flare_x + 0.008, arch_y(YC_REAR, R_REAR, 0.0), ZC_WHEEL)

        elif FRONT_ARCH_START <= i <= FRONT_ARCH_END:
            c = i - FRONT_ARCH_START
            deg = arch_top_degs[c]
            az = arch_z(ZC_WHEEL, R_FRONT, deg)
            ay = arch_y(YC_FRONT, R_FRONT, deg)
            flare_x = flank_x + 0.022 * math.sin(math.radians(deg))
            pts[2] = (flare_x, ay, az)
            pts[3] = (
                lerp(flare_x, belt_x, 0.40),
                lerp(ay, y, 0.30),
                max(az + 0.044, lerp(az, belt_z, 0.50)),
            )
            if c == 0:
                pts[0] = (sill_x + 0.018, arch_y(YC_FRONT, R_FRONT, 210.0), max(sill_z, arch_z(ZC_WHEEL, R_FRONT, 210.0)))
                pts[1] = (flare_x + 0.006, arch_y(YC_FRONT, R_FRONT, 180.0), ZC_WHEEL)
            elif c == 6:
                pts[0] = (sill_x + 0.018, arch_y(YC_FRONT, R_FRONT, -30.0), max(sill_z, arch_z(ZC_WHEEL, R_FRONT, -30.0)))
                pts[1] = (flare_x + 0.006, arch_y(YC_FRONT, R_FRONT, 0.0), ZC_WHEEL)

        # Recessed GT3 rear engine decklid bay (i = 2..3)
        if i == 2:
            pts[7] = (0.43, y, roof_z - 0.018)
            pts[8] = (0.0, y, hood_z - 0.022)
        elif i == 3:
            pts[7] = (0.46, y, roof_z - 0.015)
            pts[8] = (0.0, y, hood_z - 0.018)

        # Sharp upturned 992 GT3 ducktail lip at i = 1 (Y = -2.12 -> -2.185!)
        if i == 1:
            pts[5] = (0.67, -2.145, 0.905)
            pts[6] = (0.58, -2.175, 0.935)
            pts[7] = (0.45, -2.185, 0.945)
            pts[8] = (0.0,  -2.188, 0.948)

        # Classic 911 teardrop taper at rear quarter window (i = 10, Y = -0.89)
        if i == 10:
            pts[5] = (crest_x, y - 0.03, crest_z + 0.038)
            pts[6] = (lerp(crest_x, roof_x, 0.56), y - 0.04, lerp(crest_z + 0.038, roof_z - 0.015, 0.42))

        # Smooth sculpted 992 GT3 front bumper nose brow (i = n_cols - 1, Y = +2.22):
        # Clean rounded painted leading edge transitioning cleanly into recessed black radiator mouth!
        if i == n_cols - 1:
            pts[0] = (0.72, 2.135, 0.145)   # Painted lower bumper cheek corner
            pts[1] = (0.74, 2.165, 0.235)
            pts[2] = (0.73, 2.190, 0.320)
            pts[3] = (0.69, 2.212, 0.365)
            pts[4] = (0.63, 2.228, 0.395)   # Clean smooth horizontal nose brow!
            pts[5] = (0.51, 2.244, 0.402)
            pts[6] = (0.37, 2.252, 0.400)
            pts[7] = (0.20, 2.256, 0.398)
            pts[8] = (0.0,  2.258, 0.396)

        # Sculpted athletic rear bumper at i = 0 (with crisp ducktail drop + recessed taillight shelf)
        if i == 0:
            pts[0] = (0.71, -2.16, 0.285)
            pts[1] = (0.76, -2.20, 0.425)
            pts[2] = (0.79, -2.225, 0.585)
            pts[3] = (0.78, -2.232, 0.718)
            pts[4] = (0.75, -2.206, 0.780)  # Recessed full-width taillight channel
            pts[5] = (0.62, -2.212, 0.822)
            pts[6] = (0.46, -2.220, 0.830)
            pts[7] = (0.25, -2.224, 0.834)
            pts[8] = (0.0,  -2.226, 0.836)

        for k, p in enumerate(pts):
            in_rear_void = (REAR_ARCH_START < i < REAR_ARCH_END) and (k < 2)
            in_front_void = (FRONT_ARCH_START < i < FRONT_ARCH_END) and (k < 2)
            if not (in_rear_void or in_front_void):
                grid[i][k] = bm.verts.new(p)

    # Create outer body quad faces & classify special recessed features
    side_window_faces = []
    windshield_faces = []
    rear_glass_faces = []
    decklid_bay_faces = []
    hood_vent_faces = []

    for i in range(n_cols - 1):
        for k in range(n_rows - 1):
            v00 = grid[i][k]
            v10 = grid[i + 1][k]
            v11 = grid[i + 1][k + 1]
            v01 = grid[i][k + 1]
            if None in (v00, v10, v11, v01):
                continue
            f = bm.faces.new((v00, v10, v11, v01))
            f.material_index = 0

            y_mid = 0.5 * (ys[i] + ys[i + 1])
            if -1.52 <= y_mid <= -0.56 and k == 7:
                rear_glass_faces.append(f)
            elif 0.36 <= y_mid <= 0.92 and k == 7:
                windshield_faces.append(f)
            elif -0.92 <= y_mid <= 0.46 and k in (5, 6):
                side_window_faces.append(f)
            elif -2.06 <= y_mid <= -1.52 and k == 7:
                decklid_bay_faces.append(f)
            # Twin 992 GT3 nostril hood vents are sculpted cleanly as paired surface-conformed ducts
            # in build_gt3_aero_and_trim so the painted center bridge gleams unbroken Guards Red!

    # CRITICAL: Update face normals BEFORE any inset_region(depth=...) calls so depth pushes cleanly INWARD!
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.normal_update()

    # Inset glass regions cleanly (use_boundary=False across X=0 for seamless mirrored glass!)
    def inset_window_region(faces_list, frame_mat=2, glass_mat=1, thickness=0.024, depth=-0.014, spans_center=False):
        if not faces_list:
            return
        res = bmesh.ops.inset_region(
            bm,
            faces=faces_list,
            thickness=thickness,
            depth=0.0,
            use_boundary=not spans_center,
            use_even_offset=True,
            use_relative_offset=False,
            use_outset=False,
        )
        for f in res["faces"]:
            f.material_index = frame_mat
        res2 = bmesh.ops.inset_region(
            bm,
            faces=faces_list,
            thickness=0.008,
            depth=depth,
            use_boundary=not spans_center,
            use_even_offset=True,
        )
        for f in res2["faces"]:
            f.material_index = frame_mat
        for f in faces_list:
            f.material_index = glass_mat
        if spans_center:
            for f in faces_list + res["faces"] + res2["faces"]:
                for v in f.verts:
                    if abs(v.co.x) < 0.015:
                        v.co.x = 0.0
        for f in res["faces"]:
            for e in f.edges:
                if not (spans_center and abs(e.verts[0].co.x) < 0.005 and abs(e.verts[1].co.x) < 0.005):
                    crease_edge(bm, e.verts[0], e.verts[1], 0.72)

    inset_window_region(windshield_faces, frame_mat=2, glass_mat=1, thickness=0.024, depth=-0.010, spans_center=True)
    inset_window_region(rear_glass_faces, frame_mat=2, glass_mat=1, thickness=0.024, depth=-0.010, spans_center=True)
    inset_window_region(side_window_faces, frame_mat=2, glass_mat=1, thickness=0.019, depth=-0.014, spans_center=False)

    # Carve recessed rear decklid louver bay
    if decklid_bay_faces:
        res_d = bmesh.ops.inset_region(
            bm,
            faces=decklid_bay_faces,
            thickness=0.018,
            depth=-0.018,
            use_boundary=False,
            use_even_offset=True,
        )
        for f in res_d["faces"]:
            f.material_index = 2
        for f in decklid_bay_faces:
            f.material_index = 7
        for f in decklid_bay_faces + res_d["faces"]:
            for v in f.verts:
                if abs(v.co.x) < 0.015:
                    v.co.x = 0.0

    # Physically carve the narrow 992 GT3 recessed horizontal nose vent slot right behind front bumper crease!
    if hood_vent_faces:
        res_hv1 = bmesh.ops.inset_region(
            bm,
            faces=hood_vent_faces,
            thickness=0.012,
            depth=-0.004,
            use_boundary=False,
            use_even_offset=True,
        )
        for f in res_hv1["faces"]:
            f.material_index = 2
        res_hv2 = bmesh.ops.inset_region(
            bm,
            faces=hood_vent_faces,
            thickness=0.008,
            depth=-0.020,
            use_boundary=False,
            use_even_offset=True,
        )
        for f in res_hv2["faces"]:
            f.material_index = 2
        for f in hood_vent_faces:
            f.material_index = 7
        for f in hood_vent_faces + res_hv1["faces"] + res_hv2["faces"]:
            for v in f.verts:
                if abs(v.co.x) < 0.015:
                    v.co.x = 0.0
        for f in res_hv1["faces"]:
            for e in f.edges:
                if not (abs(e.verts[0].co.x) < 0.005 and abs(e.verts[1].co.x) < 0.005):
                    crease_edge(bm, e.verts[0], e.verts[1], 0.88)

    # Extrude both wheel-arch boundaries inward for crisp rolled fender lips + dark tubs
    def build_wheel_arch_tub(arch_start, arch_end, yc, rad, is_front):
        bnd = [grid[arch_start][0], grid[arch_start][1], grid[arch_start][2]]
        for idx in range(arch_start + 1, arch_end):
            bnd.append(grid[idx][2])
        bnd.extend([grid[arch_end][2], grid[arch_end][1], grid[arch_end][0]])

        for a, b in zip(bnd[:-1], bnd[1:]):
            crease_edge(bm, a, b, 0.90)

        ring_lip = []
        for v in bnd:
            p = v.co.copy()
            dy = p.y - yc
            dz = p.z - ZC_WHEEL
            d = math.hypot(dy, dz) + 1e-6
            p.x -= 0.024
            p.y = yc + dy * (1.0 - 0.008 / d)
            p.z = ZC_WHEEL + dz * (1.0 - 0.008 / d)
            ring_lip.append(bm.verts.new(p))

        ring_inner = []
        for v in ring_lip:
            p = v.co.copy()
            p.x = 0.48 if not is_front else 0.50
            ring_inner.append(bm.verts.new(p))

        for idx in range(len(bnd) - 1):
            f1 = bm.faces.new((bnd[idx], ring_lip[idx], ring_lip[idx + 1], bnd[idx + 1]))
            f1.material_index = 0
            crease_edge(bm, ring_lip[idx], ring_lip[idx + 1], 0.78)
            f2 = bm.faces.new((ring_lip[idx], ring_inner[idx], ring_inner[idx + 1], ring_lip[idx + 1]))
            f2.material_index = 7

        center_v = bm.verts.new((0.48 if not is_front else 0.50, yc, ZC_WHEEL))
        for idx in range(len(ring_inner) - 1):
            f3 = bm.faces.new((ring_inner[idx], center_v, ring_inner[idx + 1]))
            f3.material_index = 7

    build_wheel_arch_tub(REAR_ARCH_START, REAR_ARCH_END, YC_REAR, R_REAR, is_front=False)
    build_wheel_arch_tub(FRONT_ARCH_START, FRONT_ARCH_END, YC_FRONT, R_FRONT, is_front=True)

    # Close underbody floor cleanly
    floor_center_verts = []
    for i in range(n_cols):
        v_sill = grid[i][0]
        if v_sill is not None:
            v_c = bm.verts.new((0.0, v_sill.co.y, v_sill.co.z - 0.005))
            floor_center_verts.append((i, v_sill, v_c))
        else:
            v_c = bm.verts.new((0.0, ys[i], 0.145))
            v_s = bm.verts.new((0.53, ys[i], 0.145))
            floor_center_verts.append((i, v_s, v_c))

    for idx in range(len(floor_center_verts) - 1):
        _, s0, c0 = floor_center_verts[idx]
        _, s1, c1 = floor_center_verts[idx + 1]
        try:
            f = bm.faces.new((c0, c1, s1, s0))
            f.material_index = 7
        except ValueError:
            pass

    # Cap Rear Bumper Fascia (i = 0) with CARVED TRAPEZOIDAL 'GP OULU' PLATE POCKET
    # AND CARVED CORNER AIR-CURTAIN OUTLET VENTS!
    rear_col = [grid[0][k] for k in range(n_rows)]
    rear_center_verts = []
    for k in range(n_rows - 1):
        p = rear_col[k].co
        ry = p.y - 0.016
        if k == 4:
            ry = -2.208
        rear_center_verts.append(bm.verts.new((0.0, ry, p.z)))
    rear_center_verts.append(rear_col[n_rows - 1])

    # Mid column at X = 0.34 (defines outer edge of trapezoidal license plate pocket!)
    rear_mid_verts = []
    for k in range(n_rows - 1):
        p = rear_col[k].co
        # Taper trapezoidal pocket: slightly wider at bottom (0.35), narrower at top (0.31)
        mx = 0.35 if k == 1 else (0.31 if k == 2 else min(0.35, p.x * 0.48))
        my = p.y - 0.012
        if k == 4:
            my = -2.206
        rear_mid_verts.append(bm.verts.new((mx, my, p.z)))
    rear_mid_verts.append(rear_col[n_rows - 1])

    plate_pocket_faces = []
    corner_vent_faces = []
    for k in range(n_rows - 1):
        if k < n_rows - 2:
            f_out = bm.faces.new((rear_col[k], rear_col[k + 1], rear_mid_verts[k + 1], rear_mid_verts[k]))
            f_out.material_index = 0
            f_in = bm.faces.new((rear_mid_verts[k], rear_mid_verts[k + 1], rear_center_verts[k + 1], rear_center_verts[k]))
            f_in.material_index = 0
            if k == 1:
                plate_pocket_faces.append(f_in)
                corner_vent_faces.append(f_out)
        else:
            f_out_tri = bm.faces.new((rear_col[k], rear_col[k + 1], rear_mid_verts[k]))
            f_out_tri.material_index = 0
            f_in_tri = bm.faces.new((rear_mid_verts[k], rear_col[k + 1], rear_center_verts[k]))
            f_in_tri.material_index = 0

    # Physically carve the recessed trapezoidal GP OULU license plate pocket into rear bumper!
    # Recompute normals on newly added rear bumper faces so negative depth pushes INWARD (+Y)!
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.normal_update()
    if plate_pocket_faces:
        res_pp = bmesh.ops.inset_region(
            bm,
            faces=plate_pocket_faces,
            thickness=0.020,
            depth=-0.048,
            use_boundary=False,
            use_even_offset=True,
        )
        for fp in res_pp["faces"]:
            fp.material_index = 0  # Painted chamfered bevel walls of the plate recess!
            for e in fp.edges:
                if not (abs(e.verts[0].co.x) < 0.005 and abs(e.verts[1].co.x) < 0.005):
                    crease_edge(bm, e.verts[0], e.verts[1], 0.90)
        for f in plate_pocket_faces:
            f.material_index = 0
        for f in plate_pocket_faces + res_pp["faces"]:
            for v in f.verts:
                if abs(v.co.x) < 0.015:
                    v.co.x = 0.0

    # Physically carve the rear bumper outer corner air-curtain outlet vents!
    if corner_vent_faces:
        res_cv = bmesh.ops.inset_region(
            bm,
            faces=corner_vent_faces,
            thickness=0.036,
            depth=-0.038,
            use_boundary=True,
            use_even_offset=True,
        )
        for fc in res_cv["faces"]:
            fc.material_index = 0
            for e in fc.edges:
                crease_edge(bm, e.verts[0], e.verts[1], 0.82)
        for f in corner_vent_faces:
            f.material_index = 7  # Deep dark matte carbon air-curtain outlet!

    # Cap Front Bumper Fascia (i = n_cols - 1) with SMOOTH SCULPTED NOSE + RECESSED BLACK GT3 RADIATOR MOUTH!
    front_col = [grid[n_cols - 1][k] for k in range(n_rows)]
    front_center_verts = []
    for k in range(n_rows - 1):
        p = front_col[k].co
        # Smooth continuous transition from painted upper nose (k=3..7) into recessed radiator mouth (k=0..2)
        if k <= 1:
            fy = p.y - 0.036
        elif k == 2:
            fy = p.y - 0.022
        else:
            fy = p.y + 0.012
        front_center_verts.append(bm.verts.new((0.0, fy, p.z)))
    front_center_verts.append(front_col[n_rows - 1])

    front_mid_verts = []
    for k in range(n_rows - 1):
        p = front_col[k].co
        mx = 0.58 if k <= 2 else min(0.44, p.x * 0.58)
        if k <= 1:
            fy = p.y - 0.030
        elif k == 2:
            fy = p.y - 0.016
        else:
            fy = p.y + 0.008
        front_mid_verts.append(bm.verts.new((mx, fy, p.z)))
    front_mid_verts.append(front_col[n_rows - 1])

    for k in range(n_rows - 1):
        if k < n_rows - 2:
            # Outer cheek painted on outside (k>=2 keeps solid red bumper brow!), dark inside mouth (k<=1)!
            f_out = bm.faces.new((front_col[k], front_mid_verts[k], front_mid_verts[k + 1], front_col[k + 1]))
            f_out.material_index = 0 if k >= 2 else 2
            f_in = bm.faces.new((front_mid_verts[k], front_center_verts[k], front_center_verts[k + 1], front_mid_verts[k + 1]))
            f_in.material_index = 0 if k >= 3 else 7  # Deep black GT3 radiator mouth
        else:
            f_out_tri = bm.faces.new((front_col[k], front_mid_verts[k], front_col[k + 1]))
            f_out_tri.material_index = 0
            f_in_tri = bm.faces.new((front_mid_verts[k], front_center_verts[k], front_col[k + 1]))
            f_in_tri.material_index = 0

    # Sharp automotive character creases
    # 1) Razor-sharp upturned ducktail lip
    for k in range(5, 8):
        crease_edge(bm, grid[1][k], grid[1][k + 1], 0.98)
    # 2) Clean radiator mouth upper opening edge (NO harsh pinch on upper painted nose!)
    crease_edge(bm, front_col[2], front_mid_verts[2], 0.65)
    crease_edge(bm, front_mid_verts[2], front_center_verts[2], 0.78)
    crease_edge(bm, front_mid_verts[3], front_center_verts[3], 0.45)
    # 3) Subtle crisp horizontal frunk leading line at i = n_cols - 2 (Y = 2.11)
    for k in range(6, 8):
        crease_edge(bm, grid[n_cols - 2][k], grid[n_cols - 2][k + 1], 0.45)
    # 4) Rear taillight channel & lower bumper character ledge
    for kk in (0, 3, 4):
        crease_edge(bm, rear_col[kk], rear_mid_verts[kk], 0.88)
        crease_edge(bm, rear_mid_verts[kk], rear_center_verts[kk], 0.88)
    # 5) Rocker sill bottom edge + concave lower door crease
    for i in range(n_cols - 1):
        if grid[i][0] and grid[i + 1][0]:
            crease_edge(bm, grid[i][0], grid[i + 1][0], 0.85)

    body_obj = create_obj("Porsche911_Body", bm, mats, smooth=True)

    mir = body_obj.modifiers.new("Mirror", "MIRROR")
    mir.use_axis[0] = True
    mir.use_clip = True
    mir.merge_threshold = 0.004

    sub = body_obj.modifiers.new("Subsurf", "SUBSURF")
    sub.levels = 1
    sub.render_levels = 1
    sub.use_creases = True

    return body_obj


# ---------------------------------------------------------------------------
# 2. Showcase GT3 Aero, 3D Recessed Headlights, Swan-Neck Wing & Calipers
# ---------------------------------------------------------------------------

def build_gt3_aero_and_trim(mats, body_obj):
    bm_smooth = bmesh.new()
    bm_crisp = bmesh.new()

    # Build BVH of evaluated body mesh (Mirror + Subsurf applied) so headlights & nose vent
    # conform with 0.0 mm precision to the exact curved front fender surface!
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    bvh_body = BVHTree.FromObject(body_obj, depsgraph)

    # Material indices:
    # 0: Mat_CarPaint, 1: Mat_Glass, 2: Mat_Carbon, 3: Mat_Chrome,
    # 4: Mat_HeadlightDRL, 5: Mat_Taillight, 6: Mat_CaliperYellow,
    # 7: Mat_CarbonMatte, 8: Mat_LicensePlate, 9: Mat_HeadlightGlass

    # ------------------------------------------------------------------
    # A. FRONT CARBON CHIN SPLITTER & RECESSED GT3 RADIATOR LOUVERS
    # ------------------------------------------------------------------
    splitter_rings = []
    n_sp = 17
    for idx in range(n_sp):
        u = -1.0 + 2.0 * (idx / (n_sp - 1))
        x = u * 0.865
        y_front = 2.285 - 0.16 * (u * u) - 0.08 * (u ** 4)
        y_back = y_front - (0.30 - 0.05 * abs(u))
        z_bot = 0.112 + 0.012 * (u * u)
        z_top = z_bot + 0.028
        splitter_rings.append([
            (x, y_back, z_top),
            (x, y_front, z_top - 0.004),
            (x, y_front, z_bot),
            (x, y_back, z_bot),
        ])
    add_loft_tube(bm_smooth, 2, splitter_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    # Front splitter vertical side endplates
    for sx in (-1.0, 1.0):
        add_box(bm_crisp, 2, (sx * 0.865, 2.01, 0.152), (0.018, 0.19, 0.068), (0, 0, sx * math.radians(-10)), bevel=0.003)

    # Recessed full-width GT3 front radiator mouth frame, carbon horizontal aero blades & vertical fins
    def front_mouth_y(x):
        u = x / 0.72
        return 2.208 - 0.075 * (u * u) - 0.045 * (u ** 4)

    for gz, gh, dy_off, m_idx in (
        (0.242, 0.088, -0.022, 7),  # deep matte radiator core mesh backing
        (0.180, 0.007,  0.004, 2),  # lower horizontal aero blade
        (0.228, 0.007,  0.006, 2),  # mid aero blade
        (0.276, 0.007,  0.004, 2),  # upper aero blade
        (0.322, 0.010,  0.008, 2),  # crisp upper black intake surround lip
    ):
        g_rings = []
        for idx in range(15):
            u = -1.0 + 2.0 * (idx / 14.0)
            gx = u * 0.65
            gy = front_mouth_y(gx) + dy_off
            g_rings.append([
                (gx, gy - 0.026, gz + gh),
                (gx, gy,         gz + gh),
                (gx, gy,         gz - gh),
                (gx, gy - 0.026, gz - gh),
            ])
        add_loft_tube(bm_smooth, m_idx, g_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    # Sculpted vertical intake splitter fins (separating center radiator & side brake ducts)
    for gx in (-0.42, -0.22, 0.0, 0.22, 0.42):
        gy = front_mouth_y(gx) - 0.004
        add_box(bm_crisp, 2, (gx, gy, 0.245), (0.014, 0.052, 0.165), (0, 0, -gx * 0.25), bevel=0.002)

    # Slender 992 GT3 front bumper LED DRL / turn-signal blades sitting cleanly in front of outer radiator ducts
    for sx in (-1.0, 1.0):
        drl_rings = []
        for k in range(5):
            t = k / 4.0
            dx = sx * lerp(0.43, 0.555, t)
            dy = front_mouth_y(dx) + 0.014
            dz = 0.292
            drl_rings.append([
                (dx, dy - 0.010, dz + 0.0055),
                (dx, dy + 0.004, dz + 0.0045),
                (dx, dy + 0.004, dz - 0.0045),
                (dx, dy - 0.010, dz - 0.0055),
            ])
        add_loft_tube(bm_smooth, 4, drl_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    # ------------------------------------------------------------------
    # B. TWIN 992 GT3 NOSTRIL HOOD EXTRACTION VENTS (Conformed to Hood!)
    # ------------------------------------------------------------------
    def project_on_hood(x, y, h_off):
        loc, norm, _fidx, _d = bvh_body.ray_cast(Vector((x, y, 1.35)), Vector((0.0, 0.0, -1.0)))
        if loc is not None:
            return loc + norm.normalized() * h_off
        return Vector((x, y, eval_piecewise(y, KNOTS_HOOD_Z) + h_off))

    for sx in (-1.0, 1.0):
        # Iconic twin tapered trapezoidal 992 GT3 nostril ducts flanking the painted center bridge!
        # Outer surround sits flush (+0.003m -> +0.007m), inner throat drops cleanly dark matte!
        def nostril_quad(inset_x, inset_y, h_off):
            x_in  = sx * (0.088 + inset_x)
            x_out_f = sx * (0.315 - inset_x)
            x_out_b = sx * (0.285 - inset_x)
            y_f = 2.095 - inset_y
            y_b = 1.885 + inset_y
            # Ensure consistent CCW winding for both left & right sides
            pts_2d = [(x_in, y_b), (x_out_b, y_b), (x_out_f, y_f), (x_in, y_f)]
            if sx < 0:
                pts_2d.reverse()
            return [project_on_hood(px, py, h_off) for px, py in pts_2d]

        # Carbon bezel collar + recessed matte-black duct floor
        r_skirt = nostril_quad(-0.004, -0.004, -0.002)
        r_lip   = nostril_quad( 0.000,  0.000,  0.0055)
        r_inner = nostril_quad( 0.016,  0.016,  0.0045)
        r_floor = nostril_quad( 0.022,  0.022,  0.0018)
        add_loft_tube(bm_crisp, 2, [r_skirt, r_lip, r_inner], closed_u=False, closed_v=True)
        add_loft_tube(bm_crisp, 7, [r_inner, r_floor], closed_u=False, closed_v=True, cap_end=True)

        # Twin angled carbon radiator extraction vanes inside each nostril
        for v_frac in (0.35, 0.68):
            vy = lerp(1.905, 2.075, v_frac)
            x0 = sx * 0.105
            x1 = sx * lerp(0.270, 0.296, v_frac)
            p_mid = project_on_hood(0.5 * (x0 + x1), vy, 0.0065)
            slope_h = math.atan2(eval_piecewise(vy + 0.06, KNOTS_HOOD_Z) - eval_piecewise(vy - 0.06, KNOTS_HOOD_Z), 0.12)
            add_box(bm_crisp, 2, p_mid, (abs(x1 - x0), 0.016, 0.008), (slope_h + math.radians(16), 0, 0))

    # ------------------------------------------------------------------
    # C. SCULPTED 3D OVAL 992 MATRIX-LED PROJECTOR HEADLIGHTS (0.0 mm Gap!)
    # ------------------------------------------------------------------
    # Projected onto the exact evaluated front fender surface with a crisp metallic trim ring,
    # deep stepped dark reflector housing, protruding satin-chrome bi-LED projector barrel,
    # bold 4-point Porsche LED DRL blades, and a domed curved glossy clear lens cover!
    for sx in (-1.0, 1.0):
        ray_orig = Vector((sx * 0.650, 1.845, 1.35))
        hit_loc, hit_norm, _idx, _dist = bvh_body.ray_cast(ray_orig, Vector((0.0, 0.0, -1.0)))
        if hit_loc is None:
            hit_loc = Vector((sx * 0.650, 1.845, 0.65))
            hit_norm = Vector((sx * 0.22, 0.56, 0.80)).normalized()
        else:
            hit_norm = hit_norm.normalized()

        ref_fwd = Vector((0.0, 1.0, 0.0))
        t_y = (ref_fwd - hit_norm * ref_fwd.dot(hit_norm)).normalized()
        t_x = t_y.cross(hit_norm).normalized()
        if t_x.x * sx < 0:
            t_x = -t_x

        def project_on_fender(u, v, height_offset):
            probe = hit_loc + t_x * u + t_y * v + hit_norm * 0.25
            loc, norm, _fidx, _d = bvh_body.ray_cast(probe, -hit_norm)
            if loc is not None:
                return loc + norm.normalized() * height_offset
            loc2, norm2, _fidx2, _d2 = bvh_body.find_nearest(hit_loc + t_x * u + t_y * v)
            if loc2 is not None:
                return loc2 + norm2.normalized() * height_offset
            return hit_loc + t_x * u + t_y * v + hit_norm * height_offset

        rx_hl = 0.126
        ry_hl = 0.170
        n_seg = 28

        # 1) Flush dark-carbon outer housing skirt + crisp metallic chrome inner trim ring!
        bezel_rings = []
        for rad_scale, h_off in ((1.04, -0.004), (1.01, 0.005), (0.95, 0.007), (0.90, 0.003)):
            ring = []
            for s in range(n_seg):
                ang = s * (math.tau / n_seg)
                ring.append(project_on_fender(math.cos(ang) * rx_hl * rad_scale, math.sin(ang) * ry_hl * rad_scale, h_off))
            bezel_rings.append(ring)
        add_loft_tube(bm_smooth, 2, bezel_rings, closed_u=False, closed_v=True)

        chrome_trim_rings = []
        for rad_scale, h_off in ((0.94, 0.0075), (0.91, 0.0095), (0.88, 0.0070)):
            ring = []
            for s in range(n_seg):
                ang = s * (math.tau / n_seg)
                ring.append(project_on_fender(math.cos(ang) * rx_hl * rad_scale, math.sin(ang) * ry_hl * rad_scale, h_off))
            chrome_trim_rings.append(ring)
        add_loft_tube(bm_smooth, 3, chrome_trim_rings, closed_u=False, closed_v=True)

        # 2) Dark gunmetal stepped optical reflector bucket
        dish_rings = []
        for rad_scale, h_off in ((0.89, 0.0030), (0.58, 0.0025), (0.24, 0.0025)):
            ring = []
            for s in range(n_seg):
                ang = s * (math.tau / n_seg)
                ring.append(project_on_fender(math.cos(ang) * rx_hl * rad_scale, math.sin(ang) * ry_hl * rad_scale, h_off))
            dish_rings.append(ring)
        add_loft_tube(bm_smooth, 7, dish_rings, closed_u=False, closed_v=True, cap_end=True)

        # 3) Sculpted 3D Bi-LED Projector Barrel (satin chrome shroud + glowing inner optic core!)
        proj_rings = []
        for rad_p, h_off in ((0.048, 0.003), (0.045, 0.013), (0.036, 0.015), (0.032, 0.008)):
            ring = []
            for s in range(20):
                ang = s * (math.tau / 20.0)
                ring.append(project_on_fender(math.cos(ang) * rad_p, 0.012 + math.sin(ang) * rad_p, h_off))
            proj_rings.append(ring)
        add_loft_tube(bm_smooth, 3, proj_rings, closed_u=False, closed_v=True)

        lens_core_rings = []
        for rad_p, h_off in ((0.033, 0.008), (0.022, 0.014), (0.008, 0.016)):
            ring = []
            for s in range(18):
                ang = s * (math.tau / 18.0)
                ring.append(project_on_fender(math.cos(ang) * rad_p, 0.012 + math.sin(ang) * rad_p, h_off))
            lens_core_rings.append(ring)
        add_loft_tube(bm_smooth, 1, lens_core_rings, closed_u=False, closed_v=True, cap_end=True)

        # Secondary subtle chrome matrix LED ring below main projector
        sub_rings = []
        for rad_p, h_off in ((0.022, 0.003), (0.020, 0.009), (0.014, 0.009)):
            ring = []
            for s in range(14):
                ang = s * (math.tau / 14.0)
                ring.append(project_on_fender(math.cos(ang) * rad_p, -0.068 + math.sin(ang) * rad_p, h_off))
            sub_rings.append(ring)
        add_loft_tube(bm_smooth, 3, sub_rings, closed_u=False, closed_v=True, cap_end=True)

        # 4) Bold, unmistakable Porsche 4-Point Matrix LED DRL blades (crisp 3D light-guides!)
        for du, dv in ((-0.058, 0.068), (0.058, 0.068), (-0.058, -0.052), (0.058, -0.052)):
            ang = math.atan2(dv - 0.010, du)
            ca, sa = math.cos(ang), math.sin(ang)
            hu, hv = 0.0155, 0.0055
            corners = [(-hu, -hv), (hu, -hv), (hu, hv), (-hu, hv)]
            ring_bot = [project_on_fender(du + cu * ca - cv * sa, dv + cu * sa + cv * ca, 0.004) for cu, cv in corners]
            ring_top = [project_on_fender(du + cu * ca - cv * sa, dv + cu * sa + cv * ca, 0.0115) for cu, cv in corners]
            add_loft_tube(bm_crisp, 4, [ring_bot, ring_top], closed_u=False, closed_v=True, cap_end=True)

        # 5) Domed curved glossy clear glass headlight lens (`Mat_HeadlightGlass`) rising 21 mm cleanly over optics!
        glass_rings = []
        for rad_scale, h_off in ((0.98, 0.0055), (0.82, 0.0135), (0.54, 0.0195), (0.24, 0.0220)):
            ring = []
            for s in range(n_seg):
                ang = s * (math.tau / n_seg)
                ring.append(project_on_fender(math.cos(ang) * rx_hl * rad_scale, math.sin(ang) * ry_hl * rad_scale, h_off))
            glass_rings.append(ring)
        add_loft_tube(bm_smooth, 9, glass_rings, closed_u=False, closed_v=True, cap_end=True)

    # ------------------------------------------------------------------
    # D. SCULPTED SIDE MIRRORS, FLUSH B-PILLAR, DOOR HANDLES & SIDE SKIRTS
    # ------------------------------------------------------------------
    for sx in (-1.0, 1.0):
        add_box(bm_crisp, 2, (sx * 0.848, 0.50, 0.845), (0.092, 0.052, 0.024), (0, sx * math.radians(16), sx * math.radians(-10)), bevel=0.003)
        m_rings = []
        for u, rx, rz, oy in [
            (0.0,  0.016, 0.013,  0.048),
            (0.28, 0.052, 0.034,  0.026),
            (0.68, 0.072, 0.042, -0.014),
            (1.0,  0.058, 0.034, -0.052),
        ]:
            ring = []
            for s in range(10):
                ang = s * (math.tau / 10.0)
                px = sx * (0.905 + u * 0.012) + math.cos(ang) * rx
                py = 0.485 + oy
                pz = 0.878 + math.sin(ang) * rz
                ring.append((px, py, pz))
            m_rings.append(ring)
        add_loft_tube(bm_smooth, 0, m_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)
        add_box(bm_crisp, 1, (sx * 0.915, 0.432, 0.878), (0.100, 0.008, 0.054), (0, 0, sx * math.radians(-6)))

        # Flush B-pillar divider bar tucked cleanly inside side greenhouse window
        add_box(bm_crisp, 2, (sx * 0.588, -0.18, 1.038), (0.014, 0.044, 0.265), (math.radians(-10), sx * math.radians(-28), 0))

        # Flush 992 door handle
        add_box(bm_crisp, 7, (sx * 0.842, -0.22, 0.772), (0.014, 0.132, 0.024))
        add_box(bm_crisp, 0, (sx * 0.850, -0.22, 0.772), (0.010, 0.120, 0.018), bevel=0.002)

        # Full-length carbon motorsport rocker side skirts + rear arch flick
        add_box(bm_crisp, 2, (sx * 0.865, 0.0, 0.124), (0.082, 1.64, 0.036), bevel=0.004)
        add_box(bm_crisp, 2, (sx * 0.892, -0.80, 0.160), (0.022, 0.145, 0.082), (0, 0, sx * math.radians(8)), bevel=0.003)

    # ------------------------------------------------------------------
    # E. RECESSED REAR DECKLID ENGINE INTAKE LOUVERS & 3RD BRAKE LIGHT
    # ------------------------------------------------------------------
    n_slats = 11
    for s_idx in range(n_slats):
        u = -1.0 + 2.0 * (s_idx / (n_slats - 1))
        lx = u * 0.38
        add_box(
            bm_crisp,
            2,
            (lx, -1.79, 0.904 - 0.010 * (u * u)),
            (0.014, 0.44, 0.022),
            (math.radians(6.5), 0, 0),
        )
    add_box(bm_crisp, 2, (0.0, -1.62, 0.920), (0.82, 0.032, 0.018), (math.radians(6.5), 0, 0))
    for bx in (-0.028, 0.028):
        add_box(bm_crisp, 5, (bx, -1.60, 0.928), (0.012, 0.065, 0.012), (math.radians(7.0), 0, 0))

    # ------------------------------------------------------------------
    # F. SCULPTED SWAN-NECK GT3 REAR AIRFOIL WING (Red Top, Carbon Underside & Endplates!)
    # ------------------------------------------------------------------
    # Upper surface indices j = 0..4 -> Mat_CarPaint (0); underside j = 5..10 -> Mat_Carbon (2)!
    airfoil_2d = [
        ( 0.132,  0.004),   # 0 leading edge
        ( 0.112,  0.016),   # 1 upper front
        ( 0.068,  0.022),   # 2 upper crest
        ( 0.010,  0.020),   # 3 upper mid
        (-0.065,  0.013),   # 4 upper rear
        (-0.130,  0.003),   # 5 trailing edge top
        (-0.130, -0.002),   # 6 trailing edge bot
        (-0.065, -0.004),   # 7 underside rear
        ( 0.010, -0.007),   # 8 underside mid
        ( 0.072, -0.010),   # 9 underside front
        ( 0.116, -0.006),   # 10 underside leading
    ]
    wing_rings = []
    n_span = 13
    for s_idx in range(n_span):
        u = -1.0 + 2.0 * (s_idx / (n_span - 1))
        wx = u * 0.855
        chord_scale = 1.0 - 0.10 * (u * u)
        wy_c = -2.060 - 0.032 * (u * u)
        wz_c = 1.132 - 0.016 * (u * u)
        aoa = math.radians(7.5)
        ca, sa = math.cos(aoa), math.sin(aoa)
        ring = []
        for ly, lz in airfoil_2d:
            ly_s = ly * chord_scale
            lz_s = lz * chord_scale
            ry = ly_s * ca - lz_s * sa
            rz = ly_s * sa + lz_s * ca
            ring.append((wx, wy_c + ry, wz_c + rz))
        wing_rings.append(ring)

    def wing_mat_fn(_i, j):
        return 0 if j <= 4 else 2  # Red CarPaint top surface, exposed Carbon underside (concept_01/03)!

    add_loft_tube(bm_smooth, 2, wing_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True, mat_fn=wing_mat_fn)

    # Sculpted aerodynamic carbon wing endplates
    for sx in (-1.0, 1.0):
        ep_x = sx * 0.860
        ep_profile = [
            (-1.900, 1.152),
            (-2.215, 1.198),
            (-2.238, 1.098),
            (-2.130, 1.052),
            (-1.925, 1.078),
        ]
        t_half = 0.011
        ring_out = [(ep_x + sx * t_half, py, pz) for py, pz in ep_profile]
        ring_in = [(ep_x - sx * t_half, py, pz) for py, pz in ep_profile]
        add_loft_tube(bm_crisp, 2, [ring_in, ring_out], closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    # Over-the-top Carbon Swan-Neck Pylons
    for sx in (-1.0, 1.0):
        px = sx * 0.300
        spine = [
            (-1.815, 0.885, 0.125, 0.014),
            (-1.855, 0.975, 0.112, 0.013),
            (-1.915, 1.070, 0.102, 0.012),
            (-1.980, 1.166, 0.096, 0.012),
            (-2.042, 1.194, 0.092, 0.013),
            (-2.082, 1.162, 0.088, 0.014),
            (-2.072, 1.135, 0.092, 0.016),
        ]
        pylon_rings = []
        for sy, sz, ch, tx in spine:
            hy = ch * 0.5
            pylon_rings.append([
                (px - tx, sy + hy * 0.6, sz),
                (px,      sy + hy,       sz),
                (px + tx, sy + hy * 0.6, sz),
                (px + tx, sy - hy * 0.6, sz),
                (px,      sy - hy,       sz),
                (px - tx, sy - hy * 0.6, sz),
            ])
        add_loft_tube(bm_smooth, 2, pylon_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    # ------------------------------------------------------------------
    # G. FULL-WIDTH RAZOR-THIN 992 CRIMSON LED TAILLIGHT BAR + SMOKED CHANNEL
    # ------------------------------------------------------------------
    n_tl = 21
    housing_rings = []
    led_rings = []
    for idx in range(n_tl):
        u = -1.0 + 2.0 * (idx / (n_tl - 1))
        tx = u * 0.835
        ty = -2.238 + 0.012 * (u * u) + 0.082 * (u ** 6)
        tz = 0.780 + 0.006 * (1.0 - u * u)
        hh = 0.032 + 0.012 * (u ** 4)
        housing_rings.append([
            (tx, ty + 0.060, tz + hh),
            (tx, ty - 0.006, tz + hh * 0.90),
            (tx, ty - 0.010, tz - hh * 0.90),
            (tx, ty + 0.060, tz - hh),
        ])
        lh = 0.010 + 0.007 * (u ** 4)
        led_rings.append([
            (tx, ty - 0.006, tz + lh),
            (tx, ty - 0.020, tz + lh * 0.72),
            (tx, ty - 0.020, tz - lh * 0.72),
            (tx, ty - 0.006, tz - lh),
        ])
    add_loft_tube(bm_smooth, 2, housing_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)
    add_loft_tube(bm_smooth, 5, led_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    # Outer 992 secondary lower light-signature blades
    for sx in (-1.0, 1.0):
        sub_led = []
        for k in range(6):
            u = sx * lerp(0.55, 0.98, k / 5.0)
            tx = u * 0.835
            ty = -2.238 + 0.012 * (u * u) + 0.082 * (u ** 6)
            tz = 0.754
            sub_led.append([
                (tx, ty - 0.005, tz + 0.006),
                (tx, ty - 0.018, tz + 0.004),
                (tx, ty - 0.018, tz - 0.004),
                (tx, ty - 0.005, tz - 0.006),
            ])
        add_loft_tube(bm_smooth, 5, sub_led, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    # Rear bumper red reflector blades + carbon aero vanes inside carved corner air-curtain outlets!
    for sx in (-1.0, 1.0):
        add_box(bm_crisp, 5, (sx * 0.56, -2.216, 0.565), (0.20, 0.018, 0.015), (0, 0, sx * math.radians(6)))
        # Horizontal carbon aero slat inside carved corner outlet pocket
        add_box(bm_crisp, 2, (sx * 0.56, -2.185, 0.495), (0.28, 0.030, 0.012), (0, 0, sx * math.radians(6)))

    # ------------------------------------------------------------------
    # H. RECESSED 'GP OULU' LICENSE PLATE (Seated inside carved trapezoidal pocket!)
    # ------------------------------------------------------------------
    plate_bm = bmesh.new()
    uv_layer = plate_bm.loops.layers.uv.new("UVMap")
    pw, ph = 0.242, 0.056
    py_plate = -2.198  # Seated cleanly inside the carved -2.178 trapezoidal rear pocket!
    pz_plate = 0.502
    v_bl = plate_bm.verts.new(( pw, py_plate, pz_plate - ph))
    v_br = plate_bm.verts.new((-pw, py_plate, pz_plate - ph))
    v_tr = plate_bm.verts.new((-pw, py_plate, pz_plate + ph))
    v_tl = plate_bm.verts.new(( pw, py_plate, pz_plate + ph))
    f_plate = plate_bm.faces.new((v_br, v_bl, v_tl, v_tr))
    f_plate.material_index = 8
    for loop, uv in zip(f_plate.loops, [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]):
        loop[uv_layer].uv = uv
    add_box(plate_bm, 2, (0.0, py_plate + 0.008, pz_plate), (pw * 2 + 0.018, 0.014, ph * 2 + 0.014))
    create_obj("Porsche911_Plate", plate_bm, mats, smooth=False, auto_recalc=False)

    # ------------------------------------------------------------------
    # I. MULTI-FIN CARBON REAR DIFFUSER & TWIN HOLLOW CHROME EXHAUST TIPS
    # ------------------------------------------------------------------
    diff_rings = []
    n_df = 13
    for idx in range(n_df):
        u = -1.0 + 2.0 * (idx / (n_df - 1))
        dx = u * 0.74
        dy = -2.238 + 0.14 * (u * u)
        dz_top = 0.305 - 0.025 * (u * u)
        dz_bot = 0.155 + 0.010 * (u * u)
        diff_rings.append([
            (dx, dy + 0.22, dz_top),
            (dx, dy,        dz_top - 0.015),
            (dx, dy + 0.03, dz_bot),
            (dx, dy + 0.24, dz_bot - 0.012),
        ])
    add_loft_tube(bm_smooth, 2, diff_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    for fx in (-0.54, -0.36, -0.20, 0.20, 0.36, 0.54):
        u = fx / 0.74
        fy = -2.182 + 0.12 * (u * u)
        add_box(bm_crisp, 2, (fx, fy, 0.205), (0.016, 0.18, 0.110), (math.radians(-14), 0, 0), bevel=0.002)

    add_box(bm_crisp, 7, (0.0, -2.22, 0.215), (0.28, 0.08, 0.10))

    for ex in (-0.068, 0.068):
        r_out = 0.047
        r_in = 0.039
        segs = 20
        pipe_profile = [
            (r_out, -2.18),
            (r_out, -2.278),
            (r_out - 0.003, -2.285),
            (r_in + 0.002, -2.285),
            (r_in, -2.275),
            (r_in, -2.19),
        ]
        e_rings = []
        for rad, py in pipe_profile:
            ring = []
            for s in range(segs):
                ang = s * (math.tau / segs)
                ring.append((ex + math.cos(ang) * rad, py, 0.215 + math.sin(ang) * rad))
            e_rings.append(ring)
        add_loft_tube(bm_smooth, 3, e_rings, closed_u=False, closed_v=True)
        add_cyl(bm_crisp, 7, (ex, -2.20, 0.215), r_in * 0.98, r_in * 0.98, 0.02, 16, (math.pi / 2, 0, 0))

    # ------------------------------------------------------------------
    # J. BOLD 6-PISTON YELLOW PCCB BRAKE CALIPERS (Clearly visible behind open GT3 Y-spokes!)
    # ------------------------------------------------------------------
    for sx in (-1.0, 1.0):
        for wy, side_sign in ((1.23, -1.0), (-1.23, 1.0)):
            cal_rings = []
            r_inner = 0.146
            r_outer = 0.232
            cx_in = sx * 0.712
            cx_out = sx * 0.818
            for k in range(7):
                t = -1.0 + 2.0 * (k / 6.0)
                ang = (math.pi if side_sign < 0 else 0.0) + t * math.radians(31.0)
                taper = 1.0 - 0.16 * (t * t)
                ri = r_inner + 0.014 * (t * t)
                ro = r_outer - 0.010 * (t * t)
                x0 = lerp(cx_in, cx_out, 0.5 - 0.5 * taper)
                x1 = lerp(cx_in, cx_out, 0.5 + 0.5 * taper)
                ca, sa = math.cos(ang), math.sin(ang)
                cal_rings.append([
                    (x0, wy + ca * ri, 0.34 + sa * ri),
                    (x1, wy + ca * ri, 0.34 + sa * ri),
                    (x1, wy + ca * ro, 0.34 + sa * ro),
                    (x0, wy + ca * ro, 0.34 + sa * ro),
                ])
            add_loft_tube(bm_smooth, 6, cal_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    create_obj("Porsche911_AeroSmooth", bm_smooth, mats, smooth=True)
    create_obj("Porsche911_TrimCrisp", bm_crisp, mats, smooth=False)


# ---------------------------------------------------------------------------
# 3. High-Res 40-Seg Tires + Thicker Satin Titanium 10-Spoke Y-Rims + Slotted Rotors
# ---------------------------------------------------------------------------

def build_wheel(name, center, tire_w, mats_wheel):
    """
    Create a single high-detail Porsche 992 GT3 center-lock wheel pivoted at exact axle center.
    - 40 circumferential tire segments (butter-smooth circular contact patch at Z = 0.000 m!)
    - Thicker forged satin titanium/dark gunmetal 10-spoke (5 split-Y) rims
    - Slotted metallic ventilated brake discs + dark aluminum hats
    """
    bm = bmesh.new()
    outer_sign = 1.0 if center[0] >= 0 else -1.0
    r_tire = 0.340
    r_rim = 0.252
    hw = tire_w * 0.5

    # 1. High-Res 40-Segment Sculpted Rounded-Shoulder Tire
    tire_prof = [
        (-hw * 0.90, r_rim - 0.005),
        (-hw * 1.00, r_rim + 0.015),
        (-hw * 1.03, r_rim + 0.048),
        (-hw * 0.96, r_tire - 0.014),
        (-hw * 0.82, r_tire),
        (-hw * 0.28, r_tire),
        ( hw * 0.28, r_tire),
        ( hw * 0.82, r_tire),
        ( hw * 0.96, r_tire - 0.014),
        ( hw * 1.03, r_rim + 0.048),
        ( hw * 1.00, r_rim + 0.015),
        ( hw * 0.90, r_rim - 0.005),
    ]
    segs_tire = 40
    t_rings = []
    for lx, rad in tire_prof:
        ring = []
        for s in range(segs_tire):
            ang = s * (math.tau / segs_tire)
            ring.append((lx, math.cos(ang) * rad, math.sin(ang) * rad))
        t_rings.append(ring)
    add_loft_tube(bm, 0, t_rings, closed_u=False, closed_v=True)

    # 2. Deep 36-Segment Forged Satin Titanium/Gunmetal Rim Barrel
    ox = outer_sign * hw
    ix = -outer_sign * hw
    rim_prof = [
        (ox * 0.94, r_rim + 0.004),
        (ox * 0.96, r_rim - 0.009),
        (ox * 0.84, r_rim - 0.016),
        (ox * 0.65, r_rim - 0.023),
        (ix * 0.82, r_rim - 0.023),
        (ix * 0.92, r_rim - 0.009),
        (ix * 0.90, r_rim + 0.004),
    ]
    segs_rim = 36
    r_rings = []
    for lx, rad in rim_prof:
        ring = []
        for s in range(segs_rim):
            ang = s * (math.tau / segs_rim)
            ring.append((lx, math.cos(ang) * rad, math.sin(ang) * rad))
        r_rings.append(ring)
    add_loft_tube(bm, 1, r_rings, closed_u=False, closed_v=True)

    # 3. Sleek Open-Spoke Forged 10-Spoke (5 Split-Y) Deep-Dish Concave GT3 Spokes!
    # Narrower sculpted forged spokes create wide open windows revealing slotted rotors & yellow PCCB calipers!
    dish_depth = 0.062 if tire_w > 0.28 else 0.044
    hub_x = ox * 0.88 - outer_sign * dish_depth
    rim_attach_x = ox * 0.84

    add_cyl(bm, 1, (hub_x, 0, 0), 0.066, 0.062, 0.038, 24, (0, math.pi / 2, 0))

    for pair in range(5):
        base_ang = pair * (math.tau / 5.0)
        for branch in (-1.0, 1.0):
            a_hub = base_ang + branch * math.radians(8.5)
            a_mid = base_ang + branch * math.radians(15.5)
            a_rim = base_ang + branch * math.radians(20.0)
            stations = [
                (0.054, a_hub, hub_x,                           0.0088, 0.0135),
                (0.145, a_mid, lerp(hub_x, rim_attach_x, 0.55), 0.0074, 0.0115),
                (r_rim - 0.014, a_rim, rim_attach_x,            0.0066, 0.0105),
            ]
            sp_rings = []
            for rad, ang, sx_pos, half_t, half_d in stations:
                ca, sa = math.cos(ang), math.sin(ang)
                ty, tz = -sa, ca
                cy, cz = ca * rad, sa * rad
                sp_rings.append([
                    (sx_pos + outer_sign * half_d, cy - ty * half_t, cz - tz * half_t),
                    (sx_pos + outer_sign * half_d, cy + ty * half_t, cz + tz * half_t),
                    (sx_pos - outer_sign * half_d, cy + ty * half_t, cz + tz * half_t),
                    (sx_pos - outer_sign * half_d, cy - ty * half_t, cz - tz * half_t),
                ])
            add_loft_tube(bm, 1, sp_rings, closed_u=False, closed_v=True, cap_start=True, cap_end=True)

    # 4. Anodized Red Center-Lock Hub Nut + Chrome Collar
    add_cyl(bm, 5, (hub_x + outer_sign * 0.018, 0, 0), 0.048, 0.044, 0.016, 18, (0, math.pi / 2, 0))
    add_cyl(bm, 3, (hub_x + outer_sign * 0.028, 0, 0), 0.036, 0.032, 0.020, 14, (0, math.pi / 2, 0))
    add_cyl(bm, 4, (hub_x + outer_sign * 0.038, 0, 0), 0.019, 0.019, 0.008, 12, (0, math.pi / 2, 0))

    # 5. Prominent Metallic Slotted Ventilated Brake Rotor Disc + Dark Aluminum Hat
    rotor_x = -outer_sign * 0.024
    r_rotor = 0.218 if tire_w < 0.28 else 0.210
    add_cyl(bm, 2, (rotor_x, 0, 0), r_rotor, r_rotor, 0.026, 28, (0, math.pi / 2, 0))
    add_cyl(bm, 4, (rotor_x + outer_sign * 0.015, 0, 0), 0.100, 0.092, 0.030, 20, (0, math.pi / 2, 0))
    # 10 radial dark motorsport rotor cooling slots on outer friction face
    slot_x = rotor_x + outer_sign * 0.014
    for k in range(10):
        ang = k * (math.tau / 10.0)
        r_mid = 0.160
        cy, cz = math.cos(ang) * r_mid, math.sin(ang) * r_mid
        add_box(bm, 4, (slot_x, cy, cz), (0.004, 0.076, 0.006), (ang + math.radians(18.0), 0, 0))

    return create_obj(name, bm, mats_wheel, smooth=True, loc=center)


# ---------------------------------------------------------------------------
# 4. Optional Studio Preview Renderer (for visual inspection during dev)
# ---------------------------------------------------------------------------

def render_preview_views(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE"
    scene.render.resolution_x = 960
    scene.render.resolution_y = 600
    scene.render.image_settings.file_format = "PNG"

    world = bpy.data.worlds.new("PreviewWorld")
    scene.world = world
    if not world.use_nodes:
        world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (0.26, 0.20, 0.16, 1.0)
        bg.inputs["Strength"].default_value = 1.1

    bm_g = bmesh.new()
    bmesh.ops.create_grid(bm_g, x_segments=1, y_segments=1, size=18.0)
    mat_g = make_mat("PreviewFloor", (0.04, 0.04, 0.045), roughness=0.55)
    create_obj("_PreviewFloor", bm_g, [mat_g], smooth=False, loc=(0, 0, -0.002))

    def add_light(name, ltype, loc, rot_deg, energy, color=(1, 1, 1), size=2.0):
        ldata = bpy.data.lights.new(name, type=ltype)
        ldata.energy = energy
        ldata.color = color
        if ltype == "AREA":
            ldata.size = size
        lobj = bpy.data.objects.new(name, ldata)
        lobj.location = loc
        lobj.rotation_euler = tuple(math.radians(a) for a in rot_deg)
        scene.collection.objects.link(lobj)

    add_light("KeySun", "SUN", (4, 4, 6), (55, 0, 135), 4.0, (1.0, 0.88, 0.72))
    add_light("FillArea", "AREA", (-5, -3, 3.5), (60, 0, -55), 240.0, (0.75, 0.85, 1.0), size=4.0)
    add_light("RimArea", "AREA", (3, -6, 2.5), (72, 0, 25), 220.0, (1.0, 0.78, 0.55), size=3.5)

    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    views = [
        ("01_rear_34.png",  ( 3.30, -4.75, 1.32), (0.0, -0.10, 0.55), 46.0),
        ("02_front_34.png", ( 2.50,  4.50, 1.15), (0.0,  0.40, 0.50), 48.0),
        ("03_side_34.png",  ( 4.80,  1.80, 0.82), (0.0,  0.30, 0.55), 48.0),
        ("04_rear_low.png", ( 1.05, -4.55, 0.86), (0.0, -0.90, 0.62), 48.0),
    ]
    for fname, pos, target, lens in views:
        cam_data.lens = lens
        cam_obj.location = Vector(pos)
        direction = Vector(target) - Vector(pos)
        cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        scene.render.filepath = os.path.join(out_dir, fname)
        bpy.ops.render.render(write_still=True)
        print(f"[Preview] Rendered {scene.render.filepath}")


# ---------------------------------------------------------------------------
# 5. Scene Verification & Export
# ---------------------------------------------------------------------------

def report_stats():
    depsgraph = bpy.context.evaluated_depsgraph_get()
    total_tris = 0
    min_v = Vector((1e9, 1e9, 1e9))
    max_v = Vector((-1e9, -1e9, -1e9))
    body_min_x, body_max_x = 1e9, -1e9

    for obj in bpy.context.scene.objects:
        if obj.type != "MESH":
            continue
        eval_obj = obj.evaluated_get(depsgraph)
        mesh = eval_obj.to_mesh()
        mesh.calc_loop_triangles()
        tris = len(mesh.loop_triangles)
        total_tris += tris
        mw = eval_obj.matrix_world
        for v in mesh.vertices:
            wp = mw @ v.co
            min_v.x = min(min_v.x, wp.x)
            min_v.y = min(min_v.y, wp.y)
            min_v.z = min(min_v.z, wp.z)
            max_v.x = max(max_v.x, wp.x)
            max_v.y = max(max_v.y, wp.y)
            max_v.z = max(max_v.z, wp.z)
            if obj.name == "Porsche911_Body":
                body_min_x = min(body_min_x, wp.x)
                body_max_x = max(body_max_x, wp.x)
        print(f"  - {obj.name:24s} | tris={tris:5d} | loc=({obj.location.x:+.2f}, {obj.location.y:+.2f}, {obj.location.z:+.2f})")
        eval_obj.to_mesh_clear()

    dims = max_v - min_v
    print(f"[Stats] Total tris = {total_tris}")
    print(f"[Stats] Body width X = [{body_min_x:+.3f}, {body_max_x:+.3f}] ({body_max_x - body_min_x:.3f} m)")
    print(f"[Stats] Full BBox X  = [{min_v.x:+.3f}, {max_v.x:+.3f}] (width w/ mirrors = {dims.x:.3f} m)")
    print(f"[Stats] Full BBox Y  = [{min_v.y:+.3f}, {max_v.y:+.3f}] (length = {dims.y:.3f} m)")
    print(f"[Stats] Full BBox Z  = [{min_v.z:+.3f}, {max_v.z:+.3f}] (height = {dims.z:.3f} m)")


def main():
    reset_scene()

    # CRITICAL: Preserve exact material names Mat_CarPaint & Mat_Taillight for Three.js hooks!
    mat_paint = make_mat(
        "Mat_CarPaint",
        hex_to_linear("#c8102e"),  # Authentic Porsche Guards Red
        roughness=0.14,
        metallic=0.22,
        coat=1.0,
        coat_rough=0.03,
        specular=0.65,
    )
    mat_glass = make_mat(
        "Mat_Glass",
        (0.012, 0.016, 0.024),
        roughness=0.04,
        metallic=0.22,
        coat=1.0,
        coat_rough=0.015,
        specular=0.85,
    )
    mat_carbon = make_mat(
        "Mat_Carbon",
        (0.032, 0.034, 0.038),
        roughness=0.36,
        metallic=0.18,
        coat=0.35,
        coat_rough=0.18,
    )
    mat_chrome = make_mat(
        "Mat_Chrome",
        (0.88, 0.90, 0.92),
        roughness=0.10,
        metallic=0.98,
    )
    mat_drl = make_mat(
        "Mat_HeadlightDRL",
        (1.0, 0.97, 0.92),
        roughness=0.08,
        emission=(1.0, 0.95, 0.86),
        emission_strength=1.9,
    )
    mat_tail = make_mat(
        "Mat_Taillight",
        (0.24, 0.003, 0.006),
        roughness=0.12,
        coat=1.0,
        coat_rough=0.04,
        emission=(0.98, 0.015, 0.020),
        emission_strength=2.2,
    )
    mat_caliper = make_mat(
        "Mat_CaliperYellow",
        hex_to_linear("#f2c400"),  # Porsche PCCB Yellow
        roughness=0.20,
        metallic=0.16,
        coat=0.9,
        coat_rough=0.05,
    )
    mat_carbon_matte = make_mat(
        "Mat_CarbonMatte",
        (0.016, 0.016, 0.018),
        roughness=0.75,
        metallic=0.05,
    )
    mat_plate = make_license_plate_material("Mat_LicensePlate")
    mat_headlight_glass = make_mat(
        "Mat_HeadlightGlass",
        (0.05, 0.07, 0.09),
        roughness=0.02,
        metallic=0.10,
        coat=1.0,
        coat_rough=0.01,
        specular=0.98,
        alpha=0.20,
    )

    body_mats = [
        mat_paint,            # 0
        mat_glass,            # 1
        mat_carbon,           # 2
        mat_chrome,           # 3
        mat_drl,              # 4
        mat_tail,             # 5
        mat_caliper,          # 6
        mat_carbon_matte,     # 7
        mat_plate,            # 8
        mat_headlight_glass,  # 9
    ]

    body_obj = build_body_and_greenhouse(body_mats)
    build_gt3_aero_and_trim(body_mats, body_obj)

    # Wheel materials (satin titanium / dark gunmetal forged alloy + metallic slotted rotors)
    mat_tire = make_mat("Mat_Tire", (0.026, 0.027, 0.030), roughness=0.80, metallic=0.0)
    mat_rim = make_mat("Mat_Rim", (0.24, 0.25, 0.27), roughness=0.22, metallic=0.92, coat=0.35, coat_rough=0.08)
    mat_rotor = make_mat("Mat_BrakeRotor", (0.60, 0.62, 0.66), roughness=0.26, metallic=0.90)
    mat_hub = make_mat("Mat_CenterLockRed", hex_to_linear("#c8102e"), roughness=0.24, metallic=0.82)
    wheel_mats = [mat_tire, mat_rim, mat_rotor, mat_hub, mat_carbon_matte, mat_chrome]

    # Exact wheel centers (±0.79, ±1.23, 0.34), staggered front/rear tire widths
    build_wheel("Wheel_FL", (-0.79,  1.23, 0.34), 0.26, wheel_mats)
    build_wheel("Wheel_FR", ( 0.79,  1.23, 0.34), 0.26, wheel_mats)
    build_wheel("Wheel_RL", (-0.79, -1.23, 0.34), 0.30, wheel_mats)
    build_wheel("Wheel_RR", ( 0.79, -1.23, 0.34), 0.30, wheel_mats)

    bpy.context.view_layer.update()
    report_stats()

    blend_path = os.path.join(SCENES_DIR, "porsche_911.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)
    print(f"[Save] Saved {blend_path}")

    glb_path = os.path.join(MODELS_DIR, "porsche_911.glb")
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.export_scene.gltf(
        filepath=glb_path,
        use_selection=True,
        export_format="GLB",
        export_yup=True,
        export_apply=True,
        export_draco_mesh_compression_enable=False,
    )
    size_kb = os.path.getsize(glb_path) / 1024.0
    print(f"[Export] porsche_911.glb | size={size_kb:.1f} KB")

    if "--" in sys.argv:
        extra = sys.argv[sys.argv.index("--") + 1 :]
        if "--preview" in extra:
            p_idx = extra.index("--preview")
            out_dir = extra[p_idx + 1] if p_idx + 1 < len(extra) else os.path.join(SCENES_DIR, "preview")
            render_preview_views(out_dir)


if __name__ == "__main__":
    main()
