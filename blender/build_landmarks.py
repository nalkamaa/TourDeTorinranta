"""
Headless Blender 5.2 standalone script to build photorealistic, architecturally
faithful Oulu hero landmarks for Oulu Street GP.

Outputs:
  - blender/scenes/oulu_landmarks.blend
  - public/models/oulu_landmarks.glb

Coordinate System:
  Blender Z-up (X=East, Y=North, Z=Up), exported with export_yup=True
  to Three.js (x, z, -y). Origin is (65.0132 N, 25.4715 E).
  All landmarks stay > 9.5 m clear of the track centerline (public/track_meta.json).
"""

import json
import math
import os
import bpy
import bmesh
from mathutils import Vector, Matrix

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, ".."))
SCENES_DIR = os.path.join(PROJECT_ROOT, "blender", "scenes")
MODELS_DIR = os.path.join(PROJECT_ROOT, "public", "models")
TRACK_META_PATH = os.path.join(PROJECT_ROOT, "public", "track_meta.json")

os.makedirs(SCENES_DIR, exist_ok=True)
os.makedirs(MODELS_DIR, exist_ok=True)

ANG_GRID = math.radians(-33.5)


# ---------------------------------------------------------------------------
# Scene & Material Helpers
# ---------------------------------------------------------------------------
def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def get_or_create_collection(name):
    if name in bpy.data.collections:
        return bpy.data.collections[name]
    col = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(col)
    return col


def link_obj(obj, col):
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    col.objects.link(obj)


def make_mat(name, base_color, roughness=0.7, metallic=0.0, emission_color=None, emission_strength=0.0, coat=0.0):
    if name in bpy.data.materials:
        return bpy.data.materials[name]
    mat = bpy.data.materials.new(name=name)
    if not mat.node_tree:
        mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*base_color, 1.0)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat
    if emission_color is not None and emission_strength > 0.0:
        bsdf.inputs["Emission Color"].default_value = (*emission_color, 1.0)
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    return mat


def build_materials():
    """Exact material names matched by Three.js GoldenHourScene.ts PBR binders."""
    return {
        "cath_wall": make_mat("Mat_CathedralWall", (0.91, 0.80, 0.50), roughness=0.72),
        "copper": make_mat("Mat_CopperDome", (0.27, 0.56, 0.46), roughness=0.42, metallic=0.38),
        "market_red": make_mat("Mat_MarketHallRed", (0.58, 0.17, 0.14), roughness=0.74),
        "granary_red": make_mat("Mat_GranaryRed", (0.52, 0.14, 0.11), roughness=0.80),
        "concrete": make_mat("Mat_TheatreConcrete", (0.72, 0.70, 0.67), roughness=0.78),
        "cityhall": make_mat("Mat_CityHallOchre", (0.87, 0.70, 0.40), roughness=0.70),
        "warm_glass": make_mat(
            "Mat_WarmGlass",
            (0.46, 0.38, 0.28),
            roughness=0.14,
            metallic=0.28,
            emission_color=(1.0, 0.68, 0.30),
            emission_strength=0.35,
        ),
        "dark_roof": make_mat("Mat_DarkRoof", (0.14, 0.15, 0.17), roughness=0.58, metallic=0.28),
        "cream": make_mat("Mat_CreamTrim", (0.93, 0.90, 0.83), roughness=0.62),
        "bronze": make_mat("Mat_Bronze", (0.27, 0.22, 0.17), roughness=0.35, metallic=0.84),
        "granite": make_mat("Mat_Granite", (0.45, 0.44, 0.42), roughness=0.80),
        "gold": make_mat("Mat_GildedGold", (0.96, 0.77, 0.24), roughness=0.20, metallic=0.96),
        "white": make_mat("Mat_LandmarkWhite", (0.93, 0.92, 0.89), roughness=0.56),
        "grass": make_mat("Mat_ParkGrass", (0.18, 0.33, 0.15), roughness=0.88),
    }


# ---------------------------------------------------------------------------
# BMesh Architectural Primitives + Clean Local Box-Projected UVs
# ---------------------------------------------------------------------------
def apply_box_uvs(bm, tile_m=4.0):
    """
    Assign crisp, non-stretched architectural box-projected UVs in local space
    (call BEFORE applying world placement rotation/translation so bricks,
    timber planks, board-formed concrete, and standing-seam copper run straight).
    """
    bm.normal_update()
    uv_layer = bm.loops.layers.uv.verify()
    inv = 1.0 / max(tile_m, 0.1)
    for f in bm.faces:
        n = f.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in f.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                loop[uv_layer].uv = (co.x * inv, co.y * inv)
            elif ax >= ay:
                loop[uv_layer].uv = (co.y * inv, co.z * inv)
            else:
                loop[uv_layer].uv = (co.x * inv, co.z * inv)


def create_mesh_obj(name, bm, col, mats, smooth_mats=None, uv_tile_m=4.0, world_matrix=None):
    """
    Generate local box UVs, transform to world space, and emit a clean mesh object.
    smooth_mats: optional set of material indices to shade smooth (domes, columns, bronze).
    Note: All architectural primitives emit exact outward CCW winding; do NOT run
    global recalc_face_normals across open window/fanlight faces (which can invert them).
    """
    apply_box_uvs(bm, tile_m=uv_tile_m)
    if world_matrix is not None:
        bmesh.ops.transform(bm, matrix=world_matrix, verts=bm.verts)

    mesh = bpy.data.meshes.new(name)
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()

    if smooth_mats:
        for p in mesh.polygons:
            if p.material_index in smooth_mats:
                p.use_smooth = True

    obj = bpy.data.objects.new(name, mesh)
    link_obj(obj, col)
    if isinstance(mats, list):
        for m in mats:
            obj.data.materials.append(m)
    elif mats is not None:
        obj.data.materials.append(mats)
    return obj


def add_box(bm, mat_idx, center, size, rot_z=0.0, rot_x=0.0, rot_y=0.0):
    res = bmesh.ops.create_cube(bm, size=1.0)
    m = (
        Matrix.Translation(center)
        @ Matrix.Rotation(rot_z, 4, "Z")
        @ Matrix.Rotation(rot_y, 4, "Y")
        @ Matrix.Rotation(rot_x, 4, "X")
        @ Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    )
    bmesh.ops.transform(bm, matrix=m, verts=res["verts"])
    for v in res["verts"]:
        for f in v.link_faces:
            f.material_index = mat_idx
    return res["verts"]


def add_cyl(bm, mat_idx, center, r1, depth, segs=12, rot_z=0.0, rot_x=0.0, rot_y=0.0, r2=None, smooth=False):
    rad2 = r1 if r2 is None else r2
    res = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segs,
        radius1=r1,
        radius2=rad2,
        depth=depth,
    )
    m = (
        Matrix.Translation(center)
        @ Matrix.Rotation(rot_z, 4, "Z")
        @ Matrix.Rotation(rot_y, 4, "Y")
        @ Matrix.Rotation(rot_x, 4, "X")
    )
    bmesh.ops.transform(bm, matrix=m, verts=res["verts"])
    for v in res["verts"]:
        for f in v.link_faces:
            f.material_index = mat_idx
            if smooth and len(f.verts) == 4:
                f.smooth = True
    return res["verts"]


def add_sphere(bm, mat_idx, center, rx, ry=None, rz=None, u_segs=12, v_segs=8, smooth=True):
    ry = rx if ry is None else ry
    rz = rx if rz is None else rz
    res = bmesh.ops.create_uvsphere(bm, u_segments=u_segs, v_segments=v_segs, radius=1.0)
    m = Matrix.Translation(center) @ Matrix.Diagonal((rx, ry, rz, 1.0))
    bmesh.ops.transform(bm, matrix=m, verts=res["verts"])
    for v in res["verts"]:
        for f in v.link_faces:
            f.material_index = mat_idx
            f.smooth = smooth
    return res["verts"]


def add_dome(bm, mat_idx, center, radius, height=None, rings=6, segs=20):
    """Hemispherical or slightly ovoid dome sitting flat on center.z."""
    h = radius if height is None else height
    ring_verts = []
    for r in range(rings):
        phi = (r / rings) * (math.pi * 0.5)
        rad = radius * math.cos(phi)
        z = h * math.sin(phi)
        row = []
        for s in range(segs):
            th = (s / segs) * math.tau
            row.append(bm.verts.new((center[0] + rad * math.cos(th), center[1] + rad * math.sin(th), center[2] + z)))
        ring_verts.append(row)
    apex = bm.verts.new((center[0], center[1], center[2] + h))

    for r in range(rings - 1):
        for s in range(segs):
            sn = (s + 1) % segs
            f = bm.faces.new((ring_verts[r][s], ring_verts[r][sn], ring_verts[r + 1][sn], ring_verts[r + 1][s]))
            f.material_index = mat_idx
            f.smooth = True
    top_row = ring_verts[-1]
    for s in range(segs):
        sn = (s + 1) % segs
        f = bm.faces.new((top_row[s], top_row[sn], apex))
        f.material_index = mat_idx
        f.smooth = True
    # Cap bottom
    f_bot = bm.faces.new(list(reversed(ring_verts[0])))
    f_bot.material_index = mat_idx


def add_gable_roof(bm, mat_roof, mat_gable, center, lx, ly, h, rot_z=0.0):
    """Pitched gable roof with ridge along local X axis (length lx, span ly, height h)."""
    hx, hy = lx * 0.5, ly * 0.5
    pts = [
        Vector((-hx, -hy, 0.0)),
        Vector((hx, -hy, 0.0)),
        Vector((hx, hy, 0.0)),
        Vector((-hx, hy, 0.0)),
        Vector((-hx, 0.0, h)),
        Vector((hx, 0.0, h)),
    ]
    m = Matrix.Translation(center) @ Matrix.Rotation(rot_z, 4, "Z")
    vs = [bm.verts.new(m @ p) for p in pts]
    for fp in ((vs[0], vs[1], vs[5], vs[4]), (vs[2], vs[3], vs[4], vs[5])):
        f = bm.faces.new(fp)
        f.material_index = mat_roof
    for fp in ((vs[3], vs[0], vs[4]), (vs[1], vs[2], vs[5])):
        f = bm.faces.new(fp)
        f.material_index = mat_gable
    f_bot = bm.faces.new((vs[0], vs[3], vs[2], vs[1]))
    f_bot.material_index = mat_roof


def add_hipped_roof(bm, mat_roof, center, lx, ly, h, ridge_inset=None, rot_z=0.0):
    """Hipped standing-seam roof with ridge along X."""
    hx, hy = lx * 0.5, ly * 0.5
    ri = min(hx * 0.75, hy) if ridge_inset is None else ridge_inset
    rx = max(0.2, hx - ri)
    pts = [
        Vector((-hx, -hy, 0.0)),
        Vector((hx, -hy, 0.0)),
        Vector((hx, hy, 0.0)),
        Vector((-hx, hy, 0.0)),
        Vector((-rx, 0.0, h)),
        Vector((rx, 0.0, h)),
    ]
    m = Matrix.Translation(center) @ Matrix.Rotation(rot_z, 4, "Z")
    vs = [bm.verts.new(m @ p) for p in pts]
    for fp in (
        (vs[0], vs[1], vs[5], vs[4]),
        (vs[2], vs[3], vs[4], vs[5]),
        (vs[3], vs[0], vs[4]),
        (vs[1], vs[2], vs[5]),
        (vs[0], vs[3], vs[2], vs[1]),
    ):
        f = bm.faces.new(fp)
        f.material_index = mat_roof


def add_pediment(bm, mat_trim, mat_tympanum, center, width, depth, height, facing="X-"):
    """Triangular classical pediment."""
    hw = width * 0.5
    hd = depth * 0.5
    if facing in ("X-", "X+"):
        pts = [
            Vector((-hd, -hw, 0.0)),
            Vector((hd, -hw, 0.0)),
            Vector((hd, hw, 0.0)),
            Vector((-hd, hw, 0.0)),
            Vector((-hd, 0.0, height)),
            Vector((hd, 0.0, height)),
        ]
    else:
        pts = [
            Vector((-hw, -hd, 0.0)),
            Vector((hw, -hd, 0.0)),
            Vector((hw, hd, 0.0)),
            Vector((-hw, hd, 0.0)),
            Vector((0.0, -hd, height)),
            Vector((0.0, hd, height)),
        ]
    m = Matrix.Translation(center)
    vs = [bm.verts.new(m @ p) for p in pts]
    if facing in ("X-", "X+"):
        roof_faces = ((vs[0], vs[1], vs[5], vs[4]), (vs[2], vs[3], vs[4], vs[5]))
        end_faces = ((vs[3], vs[0], vs[4]), (vs[1], vs[2], vs[5]))
    else:
        roof_faces = ((vs[1], vs[2], vs[5], vs[4]), (vs[3], vs[0], vs[4], vs[5]))
        end_faces = ((vs[0], vs[1], vs[4]), (vs[2], vs[3], vs[5]))
    for fp in roof_faces:
        f = bm.faces.new(fp)
        f.material_index = mat_trim
    for fp in end_faces:
        f = bm.faces.new(fp)
        f.material_index = mat_tympanum
    fb = bm.faces.new((vs[0], vs[3], vs[2], vs[1]))
    fb.material_index = mat_trim


def add_curved_arch_gable(bm, mat_copper, mat_trim, mat_wall, center, span, depth, arch_h, rot_z=0.0, segs=12):
    """
    Semicircular Neo-Classical arched gable (iconic on Oulu Cathedral transepts
    and East nave end — see cathedral_park.jpg!).
    Pure Empire yellow plaster tympanum framed by crisp white architrave & copper barrel.
    Span runs along local Y, extrusion depth along local X (+X faces outward).
    """
    r_out = span * 0.5
    r_arch = r_out * 0.89
    r_in = r_out * 0.80
    hd = depth * 0.5
    m = Matrix.Translation(center) @ Matrix.Rotation(rot_z, 4, "Z")

    # Outer copper barrel roof over the arch
    outer_f, outer_b = [], []
    for k in range(segs + 1):
        a = math.pi * (k / segs)
        y = r_out * math.cos(a)
        z = arch_h * math.sin(a)
        outer_f.append(bm.verts.new(m @ Vector((hd, y, z))))
        outer_b.append(bm.verts.new(m @ Vector((-hd, y, z))))

    for k in range(segs):
        f = bm.faces.new((outer_f[k], outer_b[k], outer_b[k + 1], outer_f[k + 1]))
        f.material_index = mat_copper

    # Back wall closure (-X) in yellow plaster
    cb = bm.verts.new(m @ Vector((-hd, 0.0, 0.0)))
    for k in range(segs):
        fb = bm.faces.new((cb, outer_b[k + 1], outer_b[k]))
        fb.material_index = mat_wall

    # Front (+X) outer white classical architrave ring + pure Empire yellow tympanum!
    ring_mid = []
    ring_in = []
    for k in range(segs + 1):
        a = math.pi * (k / segs)
        ca, sa = math.cos(a), math.sin(a)
        ring_mid.append(bm.verts.new(m @ Vector((hd + 0.12, r_arch * ca, arch_h * 0.90 * sa))))
        ring_in.append(bm.verts.new(m @ Vector((hd + 0.06, r_in * ca, arch_h * 0.81 * sa))))

    cf = bm.verts.new(m @ Vector((hd + 0.06, 0.0, 0.0)))
    for k in range(segs):
        # Copper lip -> white architrave rim (proud of tympanum)
        f_rim = bm.faces.new((outer_f[k], outer_f[k + 1], ring_mid[k + 1], ring_mid[k]))
        f_rim.material_index = mat_trim
        # Inner bevel of white architrave -> yellow tympanum
        f_bev = bm.faces.new((ring_mid[k], ring_mid[k + 1], ring_in[k + 1], ring_in[k]))
        f_bev.material_index = mat_trim
        # Pure Empire yellow plaster semicircular tympanum
        f_tym = bm.faces.new((cf, ring_in[k], ring_in[k + 1]))
        f_tym.material_index = mat_wall

    # Crisp horizontal white base cornice across arch springline
    res_bar = bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.transform(bm, matrix=m @ Matrix.Translation((hd + 0.08, 0.0, 0.14)) @ Matrix.Diagonal((0.36, span * 1.02, 0.34, 1.0)), verts=res_bar["verts"])
    for v in res_bar["verts"]:
        for f in v.link_faces:
            f.material_index = mat_trim

    # Delicate radiating white sunburst ribs on the yellow tympanum (cathedral_park.jpg)
    for k in range(1, segs, 2):
        a = math.pi * (k / segs)
        y1 = r_in * 0.88 * math.cos(a)
        z1 = (arch_h * 0.72) * math.sin(a)
        p_mid = m @ Vector((hd + 0.13, y1 * 0.5, z1 * 0.5))
        length = math.hypot(y1, z1)
        rot_rib = Matrix.Translation(p_mid) @ Matrix.Rotation(rot_z, 4, "Z") @ Matrix.Rotation(a - math.pi * 0.5, 4, "X")
        res = bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.transform(bm, matrix=rot_rib @ Matrix.Diagonal((0.08, 0.10, length, 1.0)), verts=res["verts"])
        for v in res["verts"]:
            for f in v.link_faces:
                f.material_index = mat_trim


def add_3d_text(bm, mat_idx, text, center, height=0.52, depth=0.14, facing="Y+"):
    """Crisp 3D geometric block-letter frieze (for KAUPPAHALLI gable signage)."""
    # Normalized strokes in [0..1] x [0..1]: (x0, y0, x1, y1)
    glyphs = {
        "K": [(0.0, 0.0, 0.0, 1.0), (0.0, 0.5, 0.85, 1.0), (0.2, 0.56, 0.9, 0.0)],
        "A": [(0.0, 0.0, 0.45, 1.0), (0.9, 0.0, 0.45, 1.0), (0.18, 0.34, 0.72, 0.34)],
        "U": [(0.0, 1.0, 0.0, 0.12), (0.9, 1.0, 0.9, 0.12), (0.0, 0.06, 0.9, 0.06)],
        "P": [(0.0, 0.0, 0.0, 1.0), (0.0, 0.94, 0.82, 0.94), (0.82, 0.94, 0.82, 0.50), (0.0, 0.50, 0.82, 0.50)],
        "H": [(0.0, 0.0, 0.0, 1.0), (0.9, 0.0, 0.9, 1.0), (0.0, 0.50, 0.9, 0.50)],
        "L": [(0.0, 0.0, 0.0, 1.0), (0.0, 0.06, 0.82, 0.06)],
        "I": [(0.45, 0.0, 0.45, 1.0)],
    }
    rot_map = {"Y-": 0.0, "X+": math.pi * 0.5, "Y+": math.pi, "X-": -math.pi * 0.5}
    base_m = Matrix.Translation(center) @ Matrix.Rotation(rot_map[facing], 4, "Z")
    char_w = height * 0.68
    step = height * 0.86
    thick = height * 0.16
    total_w = (len(text) - 1) * step + char_w
    x_start = -total_w * 0.5

    for idx, ch in enumerate(text):
        strokes = glyphs.get(ch)
        if not strokes:
            continue
        ox = x_start + idx * step
        for x0, z0, x1, z1 in strokes:
            p0 = Vector((ox + x0 * char_w, 0.0, (z0 - 0.5) * height))
            p1 = Vector((ox + x1 * char_w, 0.0, (z1 - 0.5) * height))
            mid = (p0 + p1) * 0.5
            dv = p1 - p0
            seg_len = dv.length + thick * 0.6
            ang_y = math.atan2(dv.x, dv.z)
            m_s = (
                base_m
                @ Matrix.Translation((mid.x, -depth * 0.5, mid.z))
                @ Matrix.Rotation(ang_y, 4, "Y")
                @ Matrix.Diagonal((thick, depth, seg_len, 1.0))
            )
            res = bmesh.ops.create_cube(bm, size=1.0)
            bmesh.ops.transform(bm, matrix=m_s, verts=res["verts"])
            for v in res["verts"]:
                for f in v.link_faces:
                    f.material_index = mat_idx


def add_framed_window(
    bm,
    mat_glass,
    mat_trim,
    center,
    width,
    height,
    facing="Y-",
    arched=False,
    mullions=(1, 2),
    pediment=False,
    sill=True,
    depth=0.18,
    mat_mullion=None,
    gothic_tracery=False,
    door_mat=None,
    arch_mullions=False,
):
    """
    Crisp architectural multi-pane window or paneled arched portal door with
    3D surround, projecting sill, single-quad glass, 3D protruding casement
    mullions/muntins, optional arched fanlight + Gothic tracery, and pediment hood.
    """
    mul_mat = mat_trim if mat_mullion is None else mat_mullion
    rot_map = {"Y-": 0.0, "X+": math.pi * 0.5, "Y+": math.pi, "X-": -math.pi * 0.5}
    rz = rot_map[facing]
    base_m = Matrix.Translation(center) @ Matrix.Rotation(rz, 4, "Z")

    def lbox_5(mat_i, lx, ly, lz, sx, sy, sz):
        """5-sided relief box omitting hidden wall-facing +Y back quad (10 tris)."""
        hx, hy, hz = sx * 0.5, sy * 0.5, sz * 0.5
        pts = [
            Vector((lx - hx, ly - hy, lz - hz)),
            Vector((lx + hx, ly - hy, lz - hz)),
            Vector((lx + hx, ly - hy, lz + hz)),
            Vector((lx - hx, ly - hy, lz + hz)),
            Vector((lx - hx, ly + hy, lz - hz)),
            Vector((lx + hx, ly + hy, lz - hz)),
            Vector((lx + hx, ly + hy, lz + hz)),
            Vector((lx - hx, ly + hy, lz + hz)),
        ]
        vs = [bm.verts.new(base_m @ p) for p in pts]
        for fp in (
            (vs[0], vs[1], vs[2], vs[3]),
            (vs[4], vs[0], vs[3], vs[7]),
            (vs[1], vs[5], vs[6], vs[2]),
            (vs[3], vs[2], vs[6], vs[7]),
            (vs[4], vs[5], vs[1], vs[0]),
        ):
            f = bm.faces.new(fp)
            f.material_index = mat_i

    def lquad(mat_i, lx, ly, lz, sx, sz):
        hx, hz = sx * 0.5, sz * 0.5
        pts = [
            Vector((lx - hx, ly, lz - hz)),
            Vector((lx + hx, ly, lz - hz)),
            Vector((lx + hx, ly, lz + hz)),
            Vector((lx - hx, ly, lz + hz)),
        ]
        f = bm.faces.new([bm.verts.new(base_m @ p) for p in pts])
        f.material_index = mat_i

    frame_t = 0.16
    rect_h = height - (width * 0.45 if arched else 0.0)
    rect_cz = -height * 0.5 + rect_h * 0.5

    # Single 3D surround trim block backing the window
    lbox_5(mat_trim, 0.0, -depth * 0.42, rect_cz, width + frame_t * 1.2, depth * 0.85, rect_h + frame_t * 0.6)

    # Front-facing glass OR solid dark paneled door in the rectangular lower zone
    y_glass = -depth * 0.89
    lower_mat = mat_glass if door_mat is None else door_mat
    lquad(lower_mat, 0.0, y_glass, rect_cz, width - frame_t * 0.5, rect_h - frame_t * 0.5)

    # Projecting sill ledge
    if sill:
        lbox_5(mat_trim, 0.0, -depth * 0.85, -height * 0.5 - 0.07, width + 0.36, depth * 1.35, 0.16)

    # Semicircular arch head (always glazed fanlight even when lower zone is a solid door!)
    if arched:
        arch_r = width * 0.5
        arch_z0 = -height * 0.5 + rect_h
        segs = 6
        c_v = bm.verts.new(base_m @ Vector((0.0, y_glass, arch_z0)))
        pts_in = []
        pts_out = []
        for k in range(segs + 1):
            a = math.pi * (k / segs)
            ca, sa = math.cos(a), math.sin(a)
            pts_in.append(bm.verts.new(base_m @ Vector((arch_r * 0.88 * ca, y_glass, arch_z0 + arch_r * 0.80 * sa))))
            pts_out.append(bm.verts.new(base_m @ Vector((arch_r * 1.12 * ca, y_glass - 0.04, arch_z0 + arch_r * 1.04 * sa))))
        for k in range(segs):
            fg = bm.faces.new((c_v, pts_in[k], pts_in[k + 1]))
            fg.material_index = mat_glass
            fa = bm.faces.new((pts_in[k], pts_out[k], pts_out[k + 1], pts_in[k + 1]))
            fa.material_index = mat_trim
        # Crisp 3D transom bar at arch springline
        lbox_5(mul_mat, 0.0, y_glass - 0.04, arch_z0, width + 0.06, 0.09, 0.15)
        # Optional delicate radial fanlight tracery spokes inside arch fanlight
        if gothic_tracery:
            spoke_w = max(0.055, min(0.08, width * 0.025))
            for spoke_deg in (45, 90, 135):
                ar = math.radians(spoke_deg)
                sx_e = arch_r * 0.86 * math.cos(ar)
                sz_e = arch_r * 0.78 * math.sin(ar)
                slen = math.hypot(sx_e, sz_e)
                ms = (
                    base_m
                    @ Matrix.Translation((sx_e * 0.5, y_glass - 0.035, arch_z0 + sz_e * 0.5))
                    @ Matrix.Rotation(ar - math.pi * 0.5, 4, "Y")
                    @ Matrix.Diagonal((spoke_w, 0.06, slen, 1.0))
                )
                res_s = bmesh.ops.create_cube(bm, size=1.0)
                bmesh.ops.transform(bm, matrix=ms, verts=res_s["verts"])
                for v in res_s["verts"]:
                    for f in v.link_faces:
                        f.material_index = mul_mat

    # Crisp 3D protruding mullion / casement muntin bars (catch golden-hour shadow!)
    y_mul = y_glass - 0.04
    v_cnt, h_cnt = mullions
    bar_w = max(0.09, min(0.13, width * 0.045))
    for vi in range(1, v_cnt + 1):
        mx = -width * 0.5 + (width * vi) / (v_cnt + 1)
        lbox_5(mul_mat, mx, y_mul, rect_cz, bar_w, 0.08, rect_h - frame_t * 0.35)
        # Extend vertical mullions cleanly up to the curved arch crown (e.g. Kauppahalli gable window!)
        if arched and arch_mullions:
            arch_r = width * 0.5
            arch_z0 = -height * 0.5 + rect_h
            u_norm = abs(mx) / max(arch_r * 0.88, 1e-4)
            if u_norm < 0.96:
                a_h = arch_r * 0.80 * math.sqrt(max(0.0, 1.0 - u_norm * u_norm))
                if a_h > 0.12:
                    lbox_5(mul_mat, mx, y_mul, arch_z0 + a_h * 0.5, bar_w * 0.9, 0.08, a_h)
    if arched and arch_mullions:
        # Clean horizontal upper transom bar across the middle of the semicircular fanlight
        arch_r = width * 0.5
        arch_z0 = -height * 0.5 + rect_h
        mid_z = arch_z0 + arch_r * 0.36
        span_w = 2.0 * arch_r * 0.88 * math.sqrt(max(0.0, 1.0 - (0.36 / 0.80) ** 2))
        lbox_5(mul_mat, 0.0, y_mul, mid_z, span_w, 0.08, bar_w * 0.9)
    for hi in range(1, h_cnt + 1):
        mz = -height * 0.5 + (rect_h * hi) / (h_cnt + 1)
        lbox_5(mul_mat, 0.0, y_mul, mz, width - frame_t * 0.35, 0.08, bar_w)

    # Optional classical triangular pediment hood
    if pediment:
        pz = height * 0.5 + 0.12
        hw = (width + 0.52) * 0.5
        hd = depth * 1.05
        p_pts = [
            Vector((-hw, -hd, pz)),
            Vector((hw, -hd, pz)),
            Vector((hw, 0.0, pz)),
            Vector((-hw, 0.0, pz)),
            Vector((0.0, -hd, pz + 0.58)),
            Vector((0.0, 0.0, pz + 0.58)),
        ]
        pvs = [bm.verts.new(base_m @ p) for p in p_pts]
        for fp in ((pvs[0], pvs[1], pvs[4]), (pvs[1], pvs[2], pvs[5], pvs[4]), (pvs[3], pvs[0], pvs[4], pvs[5]), (pvs[0], pvs[3], pvs[2], pvs[1])):
            f = bm.faces.new(fp)
            f.material_index = mat_trim


# ---------------------------------------------------------------------------
# 1. Oulu Cathedral (Oulun tuomiokirkko) — (199.4, 160.0, 5.2), rot -33.5 deg
# ---------------------------------------------------------------------------
def build_cathedral(col, M):
    mats = [M["cath_wall"], M["copper"], M["dark_roof"], M["cream"], M["warm_glass"], M["gold"], M["granite"], M["white"]]
    WALL, COPPER, DARK, CREAM, GLASS, GOLD, GRANITE, WHITE = range(8)

    bm = bmesh.new()

    # Solid granite plinth under entire cruciform + tower so terrain slope never floats
    add_box(bm, GRANITE, (0.0, 0.0, -0.1), (43.2, 17.6, 1.6))
    add_box(bm, GRANITE, (0.0, 0.0, -0.1), (17.6, 41.2, 1.6))
    add_box(bm, GRANITE, (-19.5, 0.0, -0.1), (12.6, 12.6, 1.6))

    # Cruciform Empire Nave (E-W: 42 x 16.4) & Transept (N-S: 16.4 x 40)
    add_box(bm, WALL, (0.0, 0.0, 7.1), (42.0, 16.4, 13.0))
    add_box(bm, WALL, (0.0, 0.0, 7.1), (16.4, 40.0, 13.0))

    # 4 corner vestry/stairwell chambers in cross re-entrant corners (from cathedral_park.jpg)
    for sx in (-1.0, 1.0):
        for sy in (-1.0, 1.0):
            add_box(bm, WALL, (sx * 11.2, sy * 11.2, 5.2), (6.4, 6.4, 9.2))
            add_box(bm, CREAM, (sx * 11.2, sy * 11.2, 9.85), (6.8, 6.8, 0.35))
            add_hipped_roof(bm, COPPER, (sx * 11.2, sy * 11.2, 10.0), 6.8, 6.8, 2.2)

    # Crisp white eaves cornice & water-table bands wrapping nave and transept
    add_box(bm, CREAM, (0.0, 0.0, 13.5), (42.8, 17.2, 0.55))
    add_box(bm, CREAM, (0.0, 0.0, 13.5), (17.2, 40.8, 0.55))
    add_box(bm, CREAM, (0.0, 0.0, 0.9), (42.4, 16.8, 0.30))
    add_box(bm, CREAM, (0.0, 0.0, 0.9), (16.8, 40.4, 0.30))

    # Classical corner pilasters on transepts & east apse
    for px in (-20.9, 20.9):
        for py in (-7.9, 7.9):
            add_box(bm, CREAM, (px, py, 7.2), (0.55, 0.75, 12.6))
    for px in (-7.9, 7.9):
        for py in (-19.9, 19.9):
            add_box(bm, CREAM, (px, py, 7.2), (0.75, 0.55, 12.6))

    # Crisp Verdigris Green Copper pitched gable roofs over nave & transept (cathedral_classic.jpg!)
    add_gable_roof(bm, COPPER, WALL, (-0.5, 0.0, 13.75), 40.6, 17.0, 5.8, rot_z=0.0)
    add_gable_roof(bm, COPPER, WALL, (0.0, 0.0, 13.75), 39.0, 17.0, 5.8, rot_z=math.pi * 0.5)

    # Refined shallow Neo-Classical arched end pediments on N/S transepts & East end (cathedral_park.jpg!)
    # Shallow 0.85m depth & 5.55m arch height sits crisply flush with the pitched gable copper roof!
    add_curved_arch_gable(bm, COPPER, CREAM, WALL, (0.0, 19.75, 13.75), 16.9, 0.85, 5.55, rot_z=math.pi * 0.5, segs=12)
    add_curved_arch_gable(bm, COPPER, CREAM, WALL, (0.0, -19.75, 13.75), 16.9, 0.85, 5.55, rot_z=-math.pi * 0.5, segs=12)
    add_curved_arch_gable(bm, COPPER, CREAM, WALL, (20.75, 0.0, 13.75), 16.9, 0.85, 5.55, rot_z=0.0, segs=12)

    # Central Octagonal Crossing Drum + Verdigris Green Copper Dome
    add_cyl(bm, WALL, (0.0, 0.0, 20.0), 8.2, 6.6, segs=8, rot_z=math.pi / 8.0)
    add_cyl(bm, CREAM, (0.0, 0.0, 23.2), 8.55, 0.55, segs=8, rot_z=math.pi / 8.0)
    add_cyl(bm, DARK, (0.0, 0.0, 23.55), 8.25, 0.25, segs=16)
    # 8 recessed square multi-pane clerestory windows around the octagonal drum (3D dark muntin grid)
    for k in range(8):
        ang = k * (math.tau / 8.0)
        wx = math.cos(ang) * 7.65
        wy = math.sin(ang) * 7.65
        m_w = Matrix.Translation((wx, wy, 20.6)) @ Matrix.Rotation(ang, 4, "Z")
        res_f = bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.transform(bm, matrix=m_w @ Matrix.Diagonal((0.20, 2.4, 2.4, 1.0)), verts=res_f["verts"])
        for v in res_f["verts"]:
            for f in v.link_faces:
                f.material_index = CREAM
        pts = [Vector((0.12, -1.0, -1.0)), Vector((0.12, 1.0, -1.0)), Vector((0.12, 1.0, 1.0)), Vector((0.12, -1.0, 1.0))]
        f = bm.faces.new([bm.verts.new(m_w @ p) for p in pts])
        f.material_index = GLASS
        for d in (-0.34, 0.34):
            res_mv = bmesh.ops.create_cube(bm, size=1.0)
            bmesh.ops.transform(bm, matrix=m_w @ Matrix.Translation((0.16, d, 0.0)) @ Matrix.Diagonal((0.08, 0.09, 2.05, 1.0)), verts=res_mv["verts"])
            for v in res_mv["verts"]:
                for f in v.link_faces:
                    f.material_index = DARK
            res_mh = bmesh.ops.create_cube(bm, size=1.0)
            bmesh.ops.transform(bm, matrix=m_w @ Matrix.Translation((0.16, 0.0, d)) @ Matrix.Diagonal((0.08, 2.05, 0.09, 1.0)), verts=res_mh["verts"])
            for v in res_mh["verts"]:
                for f in v.link_faces:
                    f.material_index = DARK

    add_dome(bm, COPPER, (0.0, 0.0, 23.6), radius=7.95, height=6.9, rings=5, segs=18)
    # Subtle copper finial on central dome
    add_cyl(bm, GOLD, (0.0, 0.0, 31.1), 0.14, 1.2, segs=8)
    add_sphere(bm, GOLD, (0.0, 0.0, 30.8), 0.36, u_segs=10, v_segs=8)

    # Recessed Arched Multi-Pane Windows on Nave & Transepts (3D dark muntin grids!)
    for wx in (-12.5, -6.5, 6.5, 12.5):
        add_framed_window(bm, GLASS, CREAM, (wx, 8.22, 7.6), 2.4, 5.6, facing="Y+", arched=True, mullions=(2, 3), mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (wx, -8.22, 7.6), 2.4, 5.6, facing="Y-", arched=True, mullions=(2, 3), mat_mullion=DARK)
    for wy in (-15.0, 15.0):
        add_framed_window(bm, GLASS, CREAM, (8.22, wy, 7.6), 2.4, 5.6, facing="X+", arched=True, mullions=(2, 3), mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (-8.22, wy, 7.6), 2.4, 5.6, facing="X-", arched=True, mullions=(2, 3), mat_mullion=DARK)
    # North & South Transept End Portals + circular oculus above (with clean proud glass + cross muntin!)
    for sy, face_dir in ((1.0, "Y+"), (-1.0, "Y-")):
        add_box(bm, CREAM, (0.0, sy * 20.1, 2.6), (3.4, 0.45, 4.4))
        add_box(bm, DARK, (0.0, sy * 20.22, 2.4), (2.5, 0.35, 3.8))
        add_cyl(bm, CREAM, (0.0, sy * 20.10, 9.2), 1.45, 0.24, segs=12, rot_x=math.pi * 0.5)
        add_cyl(bm, GLASS, (0.0, sy * 20.18, 9.2), 1.12, 0.20, segs=12, rot_x=math.pi * 0.5)
        add_box(bm, DARK, (0.0, sy * 20.30, 9.2), (2.15, 0.08, 0.10))
        add_box(bm, DARK, (0.0, sy * 20.30, 9.2), (0.10, 0.08, 2.15))

    # -----------------------------------------------------------------------
    # West Bell Tower (56.5 m total height! Matches cathedral_tower.jpg)
    # -----------------------------------------------------------------------
    tx = -19.5

    # Tier 1: Tall Golden-Yellow Lower Tower Base (z = 0.6 .. 18.6)
    add_box(bm, WALL, (tx, 0.0, 9.6), (11.2, 11.2, 18.0))
    # Western Entrance Classical Portico (two stout Doric columns + triangular pediment!)
    add_box(bm, GRANITE, (tx - 6.6, 0.0, 0.45), (2.4, 7.2, 0.9))
    add_box(bm, DARK, (tx - 5.62, 0.0, 2.9), (0.35, 2.7, 4.4))  # dark double portal door
    add_box(bm, CREAM, (tx - 5.65, 0.0, 5.25), (0.45, 3.2, 0.32))
    for cy in (-2.5, 2.5):
        add_box(bm, CREAM, (tx - 6.75, cy, 1.08), (1.25, 1.25, 0.35))  # column plinth
        add_cyl(bm, CREAM, (tx - 6.75, cy, 3.45), 0.52, 4.4, segs=14, r2=0.44)  # stout Doric shaft
        add_box(bm, CREAM, (tx - 6.75, cy, 5.80), (1.18, 1.18, 0.34))  # capital abacus
    add_box(bm, CREAM, (tx - 6.35, 0.0, 6.45), (2.3, 6.6, 0.95))  # entablature
    # Single clean pediment (copper pitched roof + crisp cream tympanum, zero double-layer z-fighting!)
    add_pediment(bm, COPPER, CREAM, (tx - 6.35, 0.0, 6.95), 7.0, 2.45, 1.75, facing="X-")
    add_box(bm, CREAM, (tx - 7.52, 0.0, 6.96), (0.16, 7.05, 0.22))  # crisp front cornice ledge

    # Tower mid-story rectangular windows (W, N, S faces) with bold 3D dark muntin grids!
    add_framed_window(bm, GLASS, CREAM, (tx - 5.62, 0.0, 12.8), 2.1, 3.4, facing="X-", arched=False, mullions=(2, 3), mat_mullion=DARK)
    add_framed_window(bm, GLASS, CREAM, (tx, 5.62, 12.8), 2.0, 3.4, facing="Y+", arched=False, mullions=(2, 3), mat_mullion=DARK)
    add_framed_window(bm, GLASS, CREAM, (tx, -5.62, 12.8), 2.0, 3.4, facing="Y-", arched=False, mullions=(2, 3), mat_mullion=DARK)

    # Tier 1 -> 2 Stepped White Cornice & Transition Band (z = 18.6 .. 22.2)
    add_box(bm, CREAM, (tx, 0.0, 18.7), (12.4, 12.4, 0.65))
    add_box(bm, WALL, (tx, 0.0, 20.5), (10.4, 10.4, 3.2))
    add_box(bm, CREAM, (tx, 0.0, 22.15), (11.2, 11.2, 0.55))

    # Tier 3: Belfry Story with Iconic Paired Crisp WHITE Pilasters (z = 22.4 .. 32.0)
    add_box(bm, WALL, (tx, 0.0, 27.2), (9.8, 9.8, 9.6))
    for face_idx in range(4):
        ang = face_idx * (math.pi * 0.5)
        m_f = Matrix.Translation((tx, 0.0, 27.2)) @ Matrix.Rotation(ang, 4, "Z")

        def fbox(mat_i, lx, ly, lz, sx, sy, sz):
            res = bmesh.ops.create_cube(bm, size=1.0)
            bmesh.ops.transform(bm, matrix=m_f @ Matrix.Translation((lx, ly, lz)) @ Matrix.Diagonal((sx, sy, sz, 1.0)), verts=res["verts"])
            for v in res["verts"]:
                for f in v.link_faces:
                    f.material_index = mat_i

        # 4 tall white classical pilasters per side (2 paired on each flank of belfry opening)
        for py in (-4.3, -2.5, 2.5, 4.3):
            fbox(CREAM, 4.98, py, 0.0, 0.42, 0.82, 9.0)
            fbox(CREAM, 5.05, py, 4.25, 0.56, 1.05, 0.45)  # capital
            fbox(CREAM, 5.05, py, -4.25, 0.56, 1.05, 0.45)  # base
        # Recessed dark belfry louver opening & darkened acoustic louver slats (cathedral_classic.jpg!)
        fbox(CREAM, 4.96, 0.0, 0.3, 0.25, 3.1, 5.2)
        fbox(DARK, 5.02, 0.0, 0.1, 0.22, 2.5, 4.4)
        for lz in (-1.55, -0.80, -0.05, 0.70, 1.45):
            fbox(GRANITE, 5.14, 0.0, lz, 0.09, 2.38, 0.14)

    # Bold projecting cornice above Belfry (z = 32.0 .. 33.4)
    add_box(bm, CREAM, (tx, 0.0, 32.25), (11.2, 11.2, 0.70))
    add_box(bm, WALL, (tx, 0.0, 33.1), (9.4, 9.4, 1.1))
    add_box(bm, CREAM, (tx, 0.0, 33.65), (9.9, 9.9, 0.40))

    # Tier 4: Clock Story (z = 33.8 .. 40.6, 8.2 x 8.2 m)
    add_box(bm, WALL, (tx, 0.0, 37.2), (8.2, 8.2, 6.8))
    add_box(bm, CREAM, (tx, 0.0, 40.8), (9.6, 9.6, 0.75))  # top spire cornice
    for face_idx in range(4):
        ang = face_idx * (math.pi * 0.5)
        m_c = Matrix.Translation((tx, 0.0, 37.3)) @ Matrix.Rotation(ang, 4, "Z")

        # Circular clock face (white dial + dark bezel + hands)
        res_rim = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=14, radius1=1.42, radius2=1.42, depth=0.26)
        bmesh.ops.transform(bm, matrix=m_c @ Matrix.Translation((4.16, 0.0, 0.15)) @ Matrix.Rotation(math.pi * 0.5, 4, "Y"), verts=res_rim["verts"])
        for v in res_rim["verts"]:
            for f in v.link_faces:
                f.material_index = DARK

        res_dial = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=14, radius1=1.22, radius2=1.22, depth=0.22)
        bmesh.ops.transform(bm, matrix=m_c @ Matrix.Translation((4.22, 0.0, 0.15)) @ Matrix.Rotation(math.pi * 0.5, 4, "Y"), verts=res_dial["verts"])
        for v in res_dial["verts"]:
            for f in v.link_faces:
                f.material_index = WHITE

        # Clock hands (set to iconic 10:10!)
        for hand_ang, hlen, hthick in ((math.radians(50), 0.75, 0.10), (math.radians(-55), 0.98, 0.08)):
            res_h = bmesh.ops.create_cube(bm, size=1.0)
            mh = (
                m_c
                @ Matrix.Translation((4.35, 0.0, 0.15))
                @ Matrix.Rotation(hand_ang, 4, "X")
                @ Matrix.Translation((0.0, 0.0, hlen * 0.42))
                @ Matrix.Diagonal((0.06, hthick, hlen, 1.0))
            )
            bmesh.ops.transform(bm, matrix=mh, verts=res_h["verts"])
            for v in res_h["verts"]:
                for f in v.link_faces:
                    f.material_index = DARK

        # Flanking narrow clock-level multi-pane windows with 3D muntin bars (cathedral_tower.jpg!)
        for wy in (-2.75, 2.75):
            res_f = bmesh.ops.create_cube(bm, size=1.0)
            bmesh.ops.transform(bm, matrix=m_c @ Matrix.Translation((4.15, wy, 0.1)) @ Matrix.Diagonal((0.18, 1.15, 2.75, 1.0)), verts=res_f["verts"])
            for v in res_f["verts"]:
                for f in v.link_faces:
                    f.material_index = CREAM
            res_g = bmesh.ops.create_cube(bm, size=1.0)
            bmesh.ops.transform(bm, matrix=m_c @ Matrix.Translation((4.20, wy, 0.1)) @ Matrix.Diagonal((0.14, 0.85, 2.35, 1.0)), verts=res_g["verts"])
            for v in res_g["verts"]:
                for f in v.link_faces:
                    f.material_index = GLASS
            # 3D cross muntin bars on clock windows
            for d_x, d_y, d_z, s_y, s_z in ((4.28, wy, 0.1, 0.08, 2.35), (4.28, wy, -0.5, 0.88, 0.08), (4.28, wy, 0.7, 0.88, 0.08)):
                res_m = bmesh.ops.create_cube(bm, size=1.0)
                bmesh.ops.transform(bm, matrix=m_c @ Matrix.Translation((d_x, d_y, d_z)) @ Matrix.Diagonal((0.07, s_y, s_z, 1.0)), verts=res_m["verts"])
                for v in res_m["verts"]:
                    for f in v.link_faces:
                        f.material_index = DARK

    # Dark Tapered Octagonal/4-sided Spire (z = 41.15 .. 52.5, matching cathedral_tower.jpg!)
    add_cyl(bm, DARK, (tx, 0.0, 42.15), 4.65, 2.0, segs=4, rot_z=math.pi * 0.25, r2=2.95)  # concave flared skirt
    add_cyl(bm, DARK, (tx, 0.0, 47.8), 2.95, 9.4, segs=8, rot_z=math.pi / 8.0, r2=0.95)  # tall tapered dark spire
    add_cyl(bm, GOLD, (tx, 0.0, 52.6), 0.72, 0.45, segs=12, r2=0.32)  # gilded spire cap collar

    # Golden Orb & Latin Cross (peaks at exact z = 56.5 m!)
    add_sphere(bm, GOLD, (tx, 0.0, 53.35), 0.78, u_segs=14, v_segs=10)
    add_cyl(bm, GOLD, (tx, 0.0, 55.25), 0.14, 2.50, segs=8)  # vertical cross shaft to z = 56.50
    add_box(bm, GOLD, (tx, 0.0, 55.65), (0.24, 1.75, 0.26))  # cross bar

    # Low Granite Perimeter Wall + Dark Iron Churchyard Fence around Cathedral base (cathedral_tower.jpg!)
    fx0, fx1 = -28.0, 23.5
    fy0, fy1 = -22.5, 22.5
    # North, South, East continuous runs + West split around entrance portico gap (y = -4.2 .. +4.2)
    fence_runs = [
        ((fx0 + fx1) * 0.5, fy1, fx1 - fx0, 0.48, True),   # North (Linnankatu side)
        ((fx0 + fx1) * 0.5, fy0, fx1 - fx0, 0.48, True),   # South
        (fx1, 0.0, 0.48, fy1 - fy0, False),                 # East
        (fx0, (fy1 + 4.4) * 0.5, 0.48, fy1 - 4.4, False),  # West-North wing
        (fx0, (fy0 - 4.4) * 0.5, 0.48, -fy0 - 4.4, False), # West-South wing
    ]
    for rcx, rcy, rsx, rsy, is_ew in fence_runs:
        add_box(bm, GRANITE, (rcx, rcy, 0.05), (rsx, rsy, 1.25))  # deep-seated granite curb wall (never floats!)
        # Top & bottom horizontal dark wrought-iron fence rails
        add_box(bm, DARK, (rcx, rcy, 1.38), (rsx if is_ew else 0.10, 0.10 if is_ew else rsy, 0.09))
        add_box(bm, DARK, (rcx, rcy, 0.88), (rsx if is_ew else 0.10, 0.10 if is_ew else rsy, 0.08))
        span = rsx if is_ew else rsy
        n_posts = max(2, int(span / 4.8))
        for pi in range(n_posts + 1):
            t = -0.5 + (pi / n_posts)
            px = rcx + (t * span if is_ew else 0.0)
            py = rcy + (0.0 if is_ew else t * span)
            add_box(bm, DARK, (px, py, 1.05), (0.14, 0.14, 0.92))

    world_m = Matrix.Translation((199.4, 160.0, 5.34)) @ Matrix.Rotation(ANG_GRID, 4, "Z")
    return create_mesh_obj(
        "Landmark_OuluCathedral",
        bm,
        col,
        mats,
        smooth_mats={COPPER, GOLD},
        uv_tile_m=4.5,
        world_matrix=world_m,
    )


# ---------------------------------------------------------------------------
# 2. Oulu City Hall (Oulun kaupungintalo, 1886) — (14.1, 55.7, 4.2), rot -33.5
# ---------------------------------------------------------------------------
def build_city_hall(col, M):
    mats = [M["cityhall"], M["cream"], M["dark_roof"], M["warm_glass"], M["granite"], M["gold"], M["white"], M["grass"], M["market_red"], M["bronze"]]
    OCHRE, CREAM, DARK, GLASS, GRANITE, GOLD, WHITE, GRASS, FLOWER, OAK = range(10)

    bm = bmesh.new()

    # Offset palace cleanly in +Y local so EVERY part (including grand front stairs + generous circular tulip flowerbed!)
    # sits well clear of Hallituskatu track centerline (track is at y = -12.17 m -> flowerbed front at y = -0.8 -> 11.4m clear!).
    y_main = 15.7  # main 42x16 palace: y = +7.7 .. +23.7
    y_front = 7.7
    y_port = 5.9  # central projecting portico front face at y = +5.9

    # Rusticated granite foundation plinth (deep-seated down to z_local = -1.0m so zero floating on terrain slope!)
    add_box(bm, GRANITE, (0.0, y_main, -0.1), (43.0, 16.8, 2.0))
    add_box(bm, GRANITE, (0.0, y_port + 1.1, -0.1), (21.6, 3.6, 2.0))

    # Main 3-story Neo-Renaissance Palace Body (42 m wide x 16 m deep x 13.6 m tall)
    add_box(bm, OCHRE, (0.0, y_main, 7.6), (42.0, 16.0, 13.6))
    # Projecting Central Pavilion / Risalit (21 m wide, projects 1.8 m forward)
    add_box(bm, OCHRE, (0.0, y_port + 0.9, 7.9), (21.0, 2.0, 14.2))

    # Horizontal Rusticated Ground-Floor Bands + Cornice Belts (z = 0.8..5.0)
    for rz in (1.4, 2.2, 3.0, 3.8, 4.6):
        add_box(bm, OCHRE, (0.0, y_main, rz), (42.3, 16.3, 0.36))
        add_box(bm, OCHRE, (0.0, y_port + 0.9, rz), (21.3, 2.3, 0.36))

    # Crisp White Belt Cornice (above 1st floor) & Main Dentil Eaves Cornice (top)
    add_box(bm, CREAM, (0.0, y_main, 5.15), (42.8, 16.8, 0.42))
    add_box(bm, CREAM, (0.0, y_port + 0.9, 5.15), (21.8, 2.7, 0.46))
    add_box(bm, CREAM, (0.0, y_main, 14.45), (43.4, 17.4, 0.65))
    add_box(bm, CREAM, (0.0, y_port + 0.9, 14.95), (22.2, 3.0, 0.72))

    # Dentil blocks along front main cornice
    for dx in range(-20, 21, 3):
        wy_d = (y_port - 0.45) if abs(dx) <= 10.5 else (y_front - 0.25)
        wz_d = 14.50 if abs(dx) <= 10.5 else 14.05
        add_box(bm, CREAM, (dx, wy_d, wz_d), (0.65, 0.42, 0.36))

    # Low hipped dark roof over side wings + main block
    add_hipped_roof(bm, DARK, (0.0, y_main, 14.75), 42.4, 16.4, 2.6, ridge_inset=5.0)

    # 4 Prominent Giant Neo-Renaissance Classical Semi-Columns / Pilasters on Central Portico (cityhall_front.jpg!)
    for px in (-4.8, -1.6, 1.6, 4.8):
        add_box(bm, CREAM, (px, y_port - 0.22, 5.55), (1.05, 0.68, 0.48))  # molded plinth base
        add_cyl(bm, CREAM, (px, y_port - 0.26, 9.9), 0.38, 8.2, segs=12, r2=0.33, smooth=True)  # proud classical column shaft!
        add_box(bm, OCHRE, (px, y_port - 0.14, 9.9), (0.76, 0.34, 8.3))    # backing pilaster strip
        add_box(bm, CREAM, (px, y_port - 0.26, 14.18), (1.16, 0.78, 0.56))  # Ionic volute capital & abacus

    # Grand Front Stone Staircase (7 granite steps descending cleanly to ground + flanking stone balustrades)
    add_box(bm, GRANITE, (0.0, y_port - 1.5, -0.35), (11.8, 3.2, 0.75))  # buried stair foundation slab
    for st in range(7):
        step_z = 0.22 * st + 0.11
        step_y = y_port - 0.4 - (6 - st) * 0.36
        step_w = 10.2 + (6 - st) * 0.16
        add_box(bm, GRANITE, (0.0, step_y, step_z), (step_w, 0.42, 0.24))
    # Flanking granite cheek walls & iron handrails
    for sx in (-5.4, 5.4):
        add_box(bm, GRANITE, (sx, y_port - 1.5, 0.85), (0.65, 2.8, 1.75))
        add_box(bm, CREAM, (sx, y_port - 1.5, 1.78), (0.78, 2.95, 0.18))
    for rx in (-2.0, 2.0):
        add_box(bm, DARK, (rx, y_port - 1.4, 1.35), (0.08, 2.5, 0.08), rot_x=math.radians(26))

    # 3 Arched Central Entrance Portals with Dark Paneled Oak Doors + Arched Fanlights (cityhall_front.jpg!)
    for ex in (-3.2, 0.0, 3.2):
        add_framed_window(
            bm, GLASS, CREAM, (ex, y_port - 0.02, 2.95), 1.95, 3.55,
            facing="Y-", arched=True, mullions=(1, 2), sill=False,
            mat_mullion=DARK, gothic_tracery=True, door_mat=OAK,
        )
        # Raised dark oak double-door panel reliefs
        for dx_p in (-0.42, 0.42):
            add_box(bm, DARK, (ex + dx_p, y_port - 0.19, 2.15), (0.58, 0.07, 1.55))

    # Central 3-Bay Tall Windows (2nd & 3rd floor between giant pilasters) with 3D dark casement mullions!
    for bx in (-3.2, 0.0, 3.2):
        add_framed_window(bm, GLASS, CREAM, (bx, y_port - 0.02, 8.2), 2.15, 3.6, facing="Y-", arched=False, mullions=(2, 2), mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (bx, y_port - 0.02, 12.1), 2.15, 2.4, facing="Y-", arched=False, mullions=(2, 1), mat_mullion=DARK)

    # Flanking Pavilion Bays (x = ±7.8): Arched 1st, Pedimented 2nd, Circular Oculus 3rd!
    for fx in (-7.8, 7.8):
        add_framed_window(bm, GLASS, CREAM, (fx, y_port - 0.02, 2.9), 1.65, 2.8, facing="Y-", arched=True, mullions=(1, 1), mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (fx, y_port - 0.02, 8.1), 1.75, 3.1, facing="Y-", arched=False, mullions=(1, 2), pediment=True, mat_mullion=DARK)
        # Iconic circular oculus window on 3rd floor (glass sits cleanly IN FRONT of cream surround + dark cross muntins!)
        add_cyl(bm, CREAM, (fx, y_port - 0.11, 12.1), 1.05, 0.22, segs=14, rot_x=math.pi * 0.5)
        add_cyl(bm, GLASS, (fx, y_port - 0.18, 12.1), 0.78, 0.18, segs=14, rot_x=math.pi * 0.5)
        add_box(bm, DARK, (fx, y_port - 0.29, 12.1), (1.56, 0.07, 0.10))
        add_box(bm, DARK, (fx, y_port - 0.29, 12.1), (0.10, 0.07, 1.56))

    # Side Wings Front Windows (3 bays each side: x = ±12.8, ±16.0, ±19.0) with 3D dark casement cross-mullions
    for wx in (-19.0, -16.0, -12.8, 12.8, 16.0, 19.0):
        add_framed_window(bm, GLASS, CREAM, (wx, y_front - 0.02, 2.9), 1.50, 2.5, facing="Y-", arched=True, mullions=(1, 1), sill=False, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (wx, y_front - 0.02, 8.0), 1.60, 2.8, facing="Y-", arched=False, mullions=(1, 2), pediment=True, sill=False, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (wx, y_front - 0.02, 11.9), 1.50, 2.1, facing="Y-", arched=False, mullions=(1, 1), sill=False, mat_mullion=DARK)

    # East, West & Rear Windows so 360-degree chase/aerial views are equally detailed
    for wy in (y_front + 4.0, y_front + 8.0, y_front + 12.0):
        for sx, fdir in ((-21.02, "X-"), (21.02, "X+")):
            add_framed_window(bm, GLASS, CREAM, (sx, wy, 2.9), 1.50, 2.4, facing=fdir, arched=True, mullions=(1, 1), sill=False, mat_mullion=DARK)
            add_framed_window(bm, GLASS, CREAM, (sx, wy, 8.0), 1.55, 2.8, facing=fdir, arched=False, mullions=(1, 1), sill=False, mat_mullion=DARK)
            add_framed_window(bm, GLASS, CREAM, (sx, wy, 11.9), 1.45, 2.1, facing=fdir, arched=False, mullions=(1, 1), sill=False, mat_mullion=DARK)
    for wx in (-14.0, -6.0, 6.0, 14.0):
        add_framed_window(bm, GLASS, CREAM, (wx, y_main + 8.02, 8.0), 1.60, 2.8, facing="Y+", arched=False, mullions=(1, 1), sill=False, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (wx, y_main + 8.02, 11.9), 1.50, 2.1, facing="Y+", arched=False, mullions=(1, 1), sill=False, mat_mullion=DARK)

    # Central Rooftop Balustrade + Curved Pediment Crest + Flagpole
    add_box(bm, CREAM, (0.0, y_port + 0.35, 15.65), (10.4, 0.38, 0.24))  # top rail
    for bx in (-4.4, -3.5, -2.6, 2.6, 3.5, 4.4):
        add_box(bm, CREAM, (bx, y_port + 0.35, 15.28), (0.22, 0.24, 0.72))
    # Central arched coat-of-arms crest
    add_box(bm, CREAM, (0.0, y_port + 0.30, 16.05), (3.4, 0.65, 1.55))
    add_cyl(bm, CREAM, (0.0, y_port + 0.30, 16.82), 1.65, 0.65, segs=12, rot_x=math.pi * 0.5)
    add_box(bm, FLOWER, (0.0, y_port - 0.04, 16.15), (1.35, 0.14, 1.15))  # Oulu crest shield
    add_box(bm, GOLD, (0.0, y_port - 0.10, 16.45), (0.95, 0.08, 0.38))
    add_cyl(bm, WHITE, (0.0, y_port + 0.60, 20.8), 0.07, 7.6, segs=6)  # flagpole

    # TWIN CORNER MANSARD CUPOLA TOWERS (iconic silhouette of Oulu City Hall!)
    for tx in (-7.8, 7.8):
        ty = y_port + 2.4
        # Attic tower story with triple arched windows
        add_box(bm, OCHRE, (tx, ty, 16.6), (5.4, 5.4, 3.4))
        add_box(bm, CREAM, (tx, ty, 18.45), (6.1, 6.1, 0.45))
        for wx_off in (-1.45, 0.0, 1.45):
            add_framed_window(bm, GLASS, CREAM, (tx + wx_off, ty - 2.72, 16.5), 0.92, 1.9, facing="Y-", arched=True, mullions=(1, 1), sill=False, mat_mullion=DARK)
            add_framed_window(bm, GLASS, CREAM, (tx + wx_off, ty + 2.72, 16.5), 0.92, 1.9, facing="Y+", arched=True, mullions=(1, 1), sill=False, mat_mullion=DARK)

        # Curved Ogee / Bell Mansard Cupola Dome (4-tier curved dark roof profile!)
        cupola_tiers = [
            (18.65, 2.85, 2.65, 0.70),
            (19.35, 2.65, 2.15, 1.05),
            (20.40, 2.15, 1.45, 1.10),
            (21.50, 1.45, 0.95, 0.85),
        ]
        for z0, r_bot, r_top, dh in cupola_tiers:
            add_cyl(bm, DARK, (tx, ty, z0 + dh * 0.5), r_bot * 1.28, dh, segs=8, rot_z=math.pi / 8.0, r2=r_top * 1.28)

        # Bold Circular Bullseye Mansard Dormers on front/back/sides of cupola (cityhall_front.jpg!)
        for dx, dy, rx_d, ry_d in ((0, -2.62, math.pi * 0.5, 0), (0, 2.62, math.pi * 0.5, 0), (-2.62, 0, 0, math.pi * 0.5), (2.62, 0, 0, math.pi * 0.5)):
            add_cyl(bm, DARK, (tx + dx, ty + dy, 20.0), 0.92, 0.72, segs=12, rot_x=rx_d, rot_y=ry_d)
            add_cyl(bm, CREAM, (tx + dx * 1.12, ty + dy * 1.12, 20.0), 0.72, 0.16, segs=12, rot_x=rx_d, rot_y=ry_d)
            add_cyl(bm, GLASS, (tx + dx * 1.15, ty + dy * 1.15, 20.0), 0.54, 0.14, segs=12, rot_x=rx_d, rot_y=ry_d)

        # Ornate dark iron crown cresting + tall slender finial spire!
        add_box(bm, DARK, (tx, ty, 22.75), (2.1, 2.1, 0.85))
        add_box(bm, DARK, (tx, ty, 23.35), (2.3, 2.3, 0.16))
        add_cyl(bm, DARK, (tx, ty, 25.5), 0.11, 4.4, segs=6, r2=0.03)
        add_box(bm, DARK, (tx, ty, 26.2), (1.35, 0.08, 0.08))  # spire crossbar
        add_sphere(bm, GOLD, (tx, ty, 27.6), 0.18, u_segs=6, v_segs=4)

    # Signature Generous Circular Tulip Flowerbed + Ornate Cast-Iron 3-Globe Candelabra (cityhall_front.jpg!)
    # Centered cleanly in the open forecourt at y = +1.35 (min edge y = -1.15 -> > 11.0m clear of track centerline!)
    fy = 1.35
    add_cyl(bm, GRANITE, (0.0, fy, -0.05), 2.50, 0.65, segs=20)
    add_cyl(bm, GRASS, (0.0, fy, 0.30), 2.30, 0.12, segs=20)
    # Lush concentric rings of spring tulips (pink/red/cream blooms!)
    for ring_r, cnt in ((1.85, 16), (1.20, 10)):
        for k in range(cnt):
            a = k * (math.tau / cnt)
            mat_fl = FLOWER if (k % 3 != 0) else WHITE
            add_box(bm, mat_fl, (math.cos(a) * ring_r, fy + math.sin(a) * ring_r, 0.42), (0.36, 0.36, 0.18), rot_z=a)

    # Ornate Antique 3-Globe Cast-Iron Candelabra in center of flowerbed
    add_cyl(bm, DARK, (0.0, fy, 0.68), 0.56, 0.78, segs=8, r2=0.40)
    add_cyl(bm, DARK, (0.0, fy, 1.42), 0.36, 0.78, segs=8, r2=0.22)
    add_cyl(bm, DARK, (0.0, fy, 3.15), 0.13, 2.95, segs=8, r2=0.08)
    for k in range(3):
        a = k * (math.tau / 3.0) + math.pi / 6.0
        gx = math.cos(a) * 0.62
        gy = fy + math.sin(a) * 0.62
        add_box(bm, DARK, (gx * 0.5, fy + (gy - fy) * 0.5, 4.42), (0.66, 0.08, 0.08), rot_z=a)
        add_cyl(bm, GLASS, (gx, gy, 4.68), 0.20, 0.46, segs=8, r2=0.24)
        add_cyl(bm, DARK, (gx, gy, 5.00), 0.26, 0.24, segs=8, r2=0.04)

    # Seat cleanly at actual Hallituskatu ground elevation z = 3.82 m (eliminating +42cm floating!)
    world_m = Matrix.Translation((14.1, 55.7, 3.82)) @ Matrix.Rotation(ANG_GRID, 4, "Z")
    return create_mesh_obj(
        "Landmark_OuluCityHall",
        bm,
        col,
        mats,
        smooth_mats={GOLD},
        uv_tile_m=4.0,
        world_matrix=world_m,
    )


# ---------------------------------------------------------------------------
# 3. Oulu Market Hall (Kauppahalli, 1901) — (-343.3, -13.7, 1.4), rot -33.5
# ---------------------------------------------------------------------------
def build_market_hall(col, M):
    mats = [M["market_red"], M["dark_roof"], M["cream"], M["warm_glass"], M["granite"], M["gold"]]
    RED, DARK, CREAM, GLASS, GRANITE, GOLD = range(6)

    bm = bmesh.new()

    # Granite plinth (z = -0.8..0.75)
    add_box(bm, GRANITE, (0.0, 0.0, -0.02), (18.4, 43.2, 1.55))

    # Basilica-section Twin-Aisle + High Central Nave Hall (matches markethall_gable.jpg!)
    # Side aisles
    add_box(bm, RED, (-6.2, 0.0, 3.8), (5.2, 42.0, 6.2))
    add_box(bm, RED, (6.2, 0.0, 3.8), (5.2, 42.0, 6.2))
    # Central high nave
    add_box(bm, RED, (0.0, 0.0, 5.2), (9.8, 42.2, 9.0))

    # Dark standing-seam pitched roof over full width + raised clerestory monitor!
    # Stop main roof at lx=41.6 (y=±20.80) strictly BEHIND the ±21.15 brick gable walls so ZERO roof geometry slices through windows!
    add_gable_roof(bm, DARK, RED, (0.0, 0.0, 6.8), 41.6, 18.2, 4.6, rot_z=math.pi * 0.5)
    # Raised clerestory lantern along ridge with 3D mullions (markethall_front.jpg & gable.jpg!)
    add_box(bm, RED, (0.0, 0.0, 11.4), (5.2, 39.0, 1.8))
    for sx in (-2.64, 2.64):
        for wy in range(-15, 16, 5):
            add_box(bm, GLASS, (sx, wy, 11.45), (0.14, 3.6, 1.05))
            for my_off in (-1.2, 0.0, 1.2):
                add_box(bm, DARK, (sx * 1.03, wy + my_off, 11.45), (0.12, 0.12, 1.12))
            add_box(bm, DARK, (sx * 1.03, wy, 11.45), (0.10, 3.65, 0.10))
    add_gable_roof(bm, DARK, RED, (0.0, 0.0, 12.3), 39.6, 5.8, 1.7, rot_z=math.pi * 0.5)

    # Cream limestone horizontal stringcourse & cornice bands along long flanks
    add_box(bm, CREAM, (0.0, 0.0, 1.15), (18.0, 42.6, 0.34))
    add_box(bm, CREAM, (0.0, 0.0, 6.75), (18.2, 42.8, 0.42))

    # Long East & West Brick Flanks: rhythmic pilasters + tall arched multi-pane Gothic windows!
    for wy in range(-18, 19, 6):
        for sx in (-8.85, 8.85):
            add_box(bm, RED, (sx, wy, 3.9), (0.55, 0.85, 6.2))
            add_box(bm, CREAM, (sx * 1.01, wy, 7.05), (0.65, 0.95, 0.25))
    for wy in range(-15, 16, 6):
        add_framed_window(bm, GLASS, CREAM, (8.82, wy, 4.1), 2.8, 4.2, facing="X+", arched=True, mullions=(2, 2), sill=False, mat_mullion=DARK, arch_mullions=True)
        add_framed_window(bm, GLASS, CREAM, (-8.82, wy, 4.1), 2.8, 4.2, facing="X-", arched=True, mullions=(2, 2), sill=False, mat_mullion=DARK, arch_mullions=True)

    # Iconic Neo-Gothic North (+Y, facing Kauppatori/Toripolliisi!) & South (-Y) Gable Facades (markethall_gable.jpg!)
    for sy, fdir in ((1.0, "Y+"), (-1.0, "Y-")):
        gy = sy * 21.15
        g_face = sy * 21.40  # Clean proud front brick plane of gable facade!

        # Solid brick gable triangle & stepped central Gothic parapet peak rising cleanly flush at y = ±21.15 (front ±21.40)
        add_box(bm, RED, (0.0, gy, 5.4), (17.2, 0.50, 9.2))
        add_pediment(bm, CREAM, RED, (0.0, gy, 6.8), 18.0, 0.52, 4.55, facing=fdir)
        add_box(bm, RED, (0.0, gy, 11.4), (5.8, 0.52, 4.2))
        add_pediment(bm, CREAM, RED, (0.0, gy, 13.5), 6.0, 0.58, 1.75, facing=fdir)
        add_cyl(bm, CREAM, (0.0, g_face + sy * 0.08, 15.2), 0.52, 0.45, segs=10, rot_x=math.pi * 0.5)
        add_box(bm, CREAM, (0.0, g_face + sy * 0.08, 14.3), (1.4, 0.16, 1.1))

        # Upper arched clerestory window in gable peak (vertical mullions rising through full arch!)
        add_framed_window(bm, GLASS, CREAM, (0.0, g_face + sy * 0.02, 12.1), 3.4, 1.85, facing=fdir, arched=True, mullions=(3, 1), sill=True, mat_mullion=DARK, arch_mullions=True)

        # Crisp proud cream-stone frieze & high-contrast raised 3D "KAUPPAHALLI" lettering well ABOVE the grand arch!
        add_box(bm, CREAM, (0.0, g_face + sy * 0.10, 9.82), (6.8, 0.18, 0.82))
        add_3d_text(bm, DARK, "KAUPPAHALLI", (0.0, g_face + sy * 0.24, 9.82), height=0.50, depth=0.14, facing=fdir)

        # Grand sweeping arched multi-pane hall window with vertical mullions & upper transom filling the FULL arch (markethall_gable.jpg!)
        add_framed_window(bm, GLASS, CREAM, (0.0, g_face + sy * 0.02, 6.25), 6.6, 4.8, facing=fdir, arched=True, mullions=(5, 2), mat_mullion=DARK, arch_mullions=True)
        # Cream stone sign plaque cleanly below central window ("OULUN KAUPPAHALLI")
        add_box(bm, CREAM, (0.0, g_face + sy * 0.08, 2.35), (5.6, 0.18, 1.15))

        # Twin flanking arched entrance portals with solid dark-slate double doors beneath crisp fanlights!
        for dx in (-4.8, 4.8):
            add_framed_window(
                bm, GLASS, CREAM, (dx, g_face + sy * 0.02, 2.75), 2.1, 3.6,
                facing=fdir, arched=True, mullions=(1, 1), sill=False,
                mat_mullion=DARK, gothic_tracery=True, door_mat=DARK,
            )
            add_pediment(bm, CREAM, RED, (dx, g_face + sy * 0.12, 4.72), 2.5, 0.36, 0.88, facing=fdir)

        # Crenellated side-wing brick battlements with cream blind-arcading frieze (markethall_gable.jpg!)
        for sx in (-1.0, 1.0):
            add_box(bm, RED, (sx * 6.9, gy, 7.6), (4.2, 0.56, 2.2))
            add_box(bm, CREAM, (sx * 6.9, g_face + sy * 0.06, 8.05), (3.8, 0.16, 0.65))  # white frieze band
            for mx in (-1.2, -0.4, 0.4, 1.2):
                add_box(bm, RED, (sx * 6.9 + mx, gy, 8.95), (0.48, 0.56, 0.58))  # stepped merlons
                add_box(bm, CREAM, (sx * 6.9 + mx, gy, 9.30), (0.54, 0.62, 0.14))

        # Twin Neo-Gothic Corner Turrets / Pinnacles at each gable end
        for sx in (-1.0, 1.0):
            tx = sx * 8.6
            ty = sy * 20.6
            add_box(bm, RED, (tx, ty, 6.2), (3.1, 3.1, 11.4))
            add_box(bm, CREAM, (tx, ty, 9.8), (3.4, 3.4, 0.38))
            add_box(bm, CREAM, (tx, ty, 11.9), (3.5, 3.5, 0.42))
            add_box(bm, GLASS, (tx, ty + sy * 1.56, 10.8), (0.75, 0.12, 1.45))
            add_box(bm, GLASS, (tx + sx * 1.56, ty, 10.8), (0.12, 0.75, 1.45))
            add_cyl(bm, DARK, (tx, ty, 14.9), 2.35, 5.6, segs=4, rot_z=math.pi * 0.25, r2=0.14)
            add_cyl(bm, GOLD, (tx, ty, 18.2), 0.08, 1.2, segs=6)
            add_sphere(bm, GOLD, (tx, ty, 18.0), 0.22, u_segs=8, v_segs=6)

    world_m = Matrix.Translation((-343.3, -13.7, 1.50)) @ Matrix.Rotation(ANG_GRID, 4, "Z")
    return create_mesh_obj(
        "Landmark_Kauppahalli",
        bm,
        col,
        mats,
        smooth_mats={GOLD},
        uv_tile_m=3.5,
        world_matrix=world_m,
    )


# ---------------------------------------------------------------------------
# 4. Toripolliisi Statue — (-315.1, 5.6, 1.52)
# ---------------------------------------------------------------------------
def build_toripolliisi(col, M):
    mats = [M["bronze"], M["granite"], M["dark_roof"], M["gold"]]
    BRONZE, GRANITE, DARK, GOLD = range(4)

    bm = bmesh.new()

    def add_smooth_loft(mat_idx, rings_pts, cap_start=True, cap_end=True):
        rings = [[bm.verts.new(p) for p in ring] for ring in rings_pts]
        n_r = len(rings)
        n_p = len(rings[0])
        for i in range(n_r - 1):
            r0, r1 = rings[i], rings[i + 1]
            for j in range(n_p):
                jn = (j + 1) % n_p
                f = bm.faces.new((r0[j], r0[jn], r1[jn], r1[j]))
                f.material_index = mat_idx
                f.smooth = True
        if cap_start:
            f0 = bm.faces.new(list(reversed(rings[0])))
            f0.material_index = mat_idx
        if cap_end:
            f1 = bm.faces.new(rings[-1])
            f1.material_index = mat_idx

    # Compact, authentic Nordic dark-granite pedestal (1.50m base, 1.12m tall — matches concept_01 & real statue!)
    add_box(bm, GRANITE, (0.0, 0.0, 0.04), (1.56, 1.56, 0.42))
    add_box(bm, GRANITE, (0.0, 0.0, 0.62), (1.18, 1.18, 0.80))
    add_box(bm, DARK, (0.0, 0.0, 1.07), (1.28, 1.28, 0.12))  # beveled dark granite cap
    add_box(bm, BRONZE, (0.60, 0.0, 0.68), (0.04, 0.56, 0.24))  # front commemorative bronze plaque

    # Sculpted Iconic Stout Bronze Toripolliisi Policeman (~2.25 m bronze figure, facing +X toward Kauppatori)
    z0 = 1.13
    add_cyl(bm, BRONZE, (0.0, 0.0, z0 + 0.04), 0.48, 0.08, segs=16, smooth=True)

    # Sturdy leather boots & stout planted legs
    for sy in (-0.18, 0.18):
        add_box(bm, BRONZE, (0.09, sy, z0 + 0.13), (0.34, 0.18, 0.14))  # boot foot
        add_sphere(bm, BRONZE, (0.21, sy, z0 + 0.13), 0.11, 0.09, 0.07, u_segs=10, v_segs=6)  # rounded boot toe
        add_cyl(bm, BRONZE, (0.0, sy, z0 + 0.44), 0.12, 0.56, segs=12, r2=0.16, smooth=True)  # trouser leg

    # Smoothly lofted single-piece iconic barrel-chested double-breasted police greatcoat!
    # (z_off, rx_front_back, ry_width, x_center)
    coat_profile = [
        (0.60, 0.40, 0.44, 0.00),   # flared coat hem
        (0.82, 0.42, 0.45, 0.02),   # lower coat hip
        (1.06, 0.45, 0.44, 0.05),   # iconic stout round belly!
        (1.20, 0.41, 0.42, 0.03),   # belted waist cinch
        (1.42, 0.40, 0.47, 0.02),   # broad barrel chest
        (1.62, 0.32, 0.50, 0.00),   # muscular broad rounded shoulders
        (1.72, 0.22, 0.30, 0.00),   # upper shoulder collar transition
        (1.80, 0.17, 0.19, 0.00),   # high standing coat collar
    ]
    n_cseg = 18
    coat_rings = []
    for cz, rx, ry, cx in coat_profile:
        ring = []
        for s in range(n_cseg):
            a = (s / n_cseg) * math.tau
            ring.append((cx + math.cos(a) * rx, math.sin(a) * ry, z0 + cz))
        coat_rings.append(ring)
    add_smooth_loft(BRONZE, coat_rings, cap_start=True, cap_end=True)

    # Belted waist + brass buckle + double-breasted coat lapel & twin rows of uniform buttons
    add_cyl(bm, DARK, (0.03, 0.0, z0 + 1.18), 0.435, 0.09, segs=18, smooth=True)
    add_box(bm, GOLD, (0.46, 0.0, z0 + 1.18), (0.05, 0.13, 0.10))
    for bz in (1.30, 1.43, 1.56):
        for by in (-0.11, 0.11):
            add_sphere(bm, GOLD, (0.40, by, z0 + bz), 0.028, u_segs=6, v_segs=4)

    # Smoothly lofted continuous arms curving seamlessly from shoulders to clasped hands behind back!
    # ZERO detached cylinders or clipping!
    for sy in (-1.0, 1.0):
        arm_spine = [
            (Vector(( 0.00, sy * 0.36, z0 + 1.60)), 0.155),  # deep inside shoulder socket
            (Vector((-0.02, sy * 0.48, z0 + 1.52)), 0.145),  # deltoid cap
            (Vector((-0.10, sy * 0.51, z0 + 1.32)), 0.125),  # upper arm
            (Vector((-0.24, sy * 0.44, z0 + 1.13)), 0.115),  # bent elbow
            (Vector((-0.37, sy * 0.24, z0 + 1.07)), 0.095),  # forearm sweeping behind back
            (Vector((-0.42, sy * 0.05, z0 + 1.05)), 0.088),  # wrist / clasped hands
        ]
        arm_rings = []
        for idx_s, (pt, rad) in enumerate(arm_spine):
            if idx_s == 0:
                tang = (arm_spine[1][0] - pt).normalized()
            elif idx_s == len(arm_spine) - 1:
                tang = (pt - arm_spine[-2][0]).normalized()
            else:
                tang = (arm_spine[idx_s + 1][0] - arm_spine[idx_s - 1][0]).normalized()
            ref = Vector((0.0, 0.0, 1.0)) if abs(tang.z) < 0.9 else Vector((1.0, 0.0, 0.0))
            u_ax = ref.cross(tang).normalized()
            v_ax = tang.cross(u_ax).normalized()
            ring = []
            for s in range(12):
                a = (s / 12.0) * math.tau
                ring.append(pt + (u_ax * math.cos(a) + v_ax * math.sin(a)) * rad)
            arm_rings.append(ring)
        add_smooth_loft(BRONZE, arm_rings, cap_start=True, cap_end=True)
    # Clasped gloved hands behind lower back
    add_sphere(bm, BRONZE, (-0.43, 0.0, z0 + 1.05), 0.10, 0.15, 0.09, u_segs=10, v_segs=6)

    # Expressive Sculpted Bronze Head, Mustache & Iconic Finnish Police Peaked Cap!
    add_cyl(bm, BRONZE, (0.01, 0.0, z0 + 1.84), 0.13, 0.12, segs=12, smooth=True)  # neck
    add_sphere(bm, BRONZE, (0.03, 0.0, z0 + 1.97), 0.19, 0.17, 0.21, u_segs=14, v_segs=10)  # head
    add_sphere(bm, BRONZE, (0.21, 0.0, z0 + 1.96), 0.05, 0.035, 0.05, u_segs=8, v_segs=6)   # nose
    add_sphere(bm, BRONZE, (0.19, 0.0, z0 + 1.89), 0.045, 0.10, 0.035, u_segs=8, v_segs=6)  # stout mustache/chin
    # Classic cylindrical Finnish police cap + dark cap band + forward visor + gold cockade
    add_cyl(bm, DARK, (0.02, 0.0, z0 + 2.11), 0.185, 0.06, segs=16, smooth=True)
    add_cyl(bm, BRONZE, (0.02, 0.0, z0 + 2.19), 0.18, 0.13, segs=16, r2=0.22, smooth=True)
    add_cyl(bm, DARK, (0.17, 0.0, z0 + 2.09), 0.16, 0.032, segs=12, rot_y=math.radians(16), smooth=True)  # peaked visor
    add_sphere(bm, GOLD, (0.21, 0.0, z0 + 2.19), 0.032, u_segs=8, v_segs=6)  # cap emblem

    world_m = Matrix.Translation((-315.1, 5.6, 1.52)) @ Matrix.Rotation(math.radians(-22.0), 4, "Z")
    return create_mesh_obj(
        "Landmark_Toripolliisi",
        bm,
        col,
        mats,
        smooth_mats={BRONZE, GOLD},
        uv_tile_m=2.0,
        world_matrix=world_m,
    )


# ---------------------------------------------------------------------------
# 5. Torinranta Red Granaries (Toriaitat) — 6 Historic Waterfront Granaries
# ---------------------------------------------------------------------------
def build_granaries(col, M):
    mats = [M["granary_red"], M["dark_roof"], M["cream"], M["warm_glass"], M["granite"], M["market_red"]]
    RED, DARK, CREAM, GLASS, GRANITE, BRICK = range(6)

    # Exact rotated (-33.5 deg) OSM footprints so ALL 6 granaries sit cleanly with cobbled alleys & ZERO clipping!
    granaries = [
        ("Loimu",       -287.1, 56.5, 1.54, 7.6,  7.2, 5.6),
        ("Aitta22",     -283.3, 62.9, 1.55, 7.7,  7.5, 5.9),
        ("Tervasoihtu", -295.5, 61.9, 1.52, 8.2,  7.2, 5.8),
        ("SuolaAitta",  -291.3, 68.6, 1.53, 8.2,  7.5, 6.0),
        ("ToriAitta1",  -312.0, 26.0, 1.51, 8.8, 10.6, 5.8),
        ("ToriAitta2",  -302.0, 42.0, 1.52, 8.8, 10.6, 6.0),
    ]

    bm_master = bmesh.new()
    for idx, (_gname, gx, gy, gz, gw, gd, gh) in enumerate(granaries):
        bm_g = bmesh.new()

        # Granite rubble foundation plinth
        add_box(bm_g, GRANITE, (0.0, 0.0, -0.05), (gw + 0.30, gd + 0.30, 1.2))
        # Red weathered vertical-plank timber walls
        add_box(bm_g, RED, (0.0, 0.0, 0.55 + gh * 0.5), (gw, gd, gh))

        # Crisp white corner trim boards
        for sx in (-1.0, 1.0):
            for sy in (-1.0, 1.0):
                add_box(bm_g, CREAM, (sx * (gw * 0.5 - 0.04), sy * (gd * 0.5 - 0.04), 0.55 + gh * 0.5), (0.24, 0.24, gh + 0.06))

        # Steep pitched dark metal/shingle roof with compact eaves + white fascia/bargeboards
        roof_z = 0.55 + gh
        roof_h = 3.3 + (idx % 2) * 0.30
        add_gable_roof(bm_g, DARK, RED, (0.0, 0.0, roof_z), gw + 0.65, gd + 0.70, roof_h, rot_z=0.0)
        for sy in (-1.0, 1.0):
            add_box(bm_g, CREAM, (0.0, sy * (gd * 0.5 + 0.32), roof_z - 0.04), (gw + 0.68, 0.12, 0.22))
        # Brick chimney offset off ridge
        add_box(bm_g, BRICK, (gw * 0.18, -gd * 0.15, roof_z + roof_h * 0.72), (0.78, 0.78, 2.0))
        add_box(bm_g, DARK, (gw * 0.18, -gd * 0.15, roof_z + roof_h * 0.72 + 1.05), (0.94, 0.94, 0.14))

        # Authentic Historic Granary Facades (bldg_03):
        # - Ground-floor heavy dark-timber double warehouse doors + granite doorstep
        # - Upper-gable timber loft loading doors + protruding hoist pulley beam!
        # - Multi-pane white-trimmed windows with 3D cross-mullions (NO ugly floating grey porch awnings!)
        for sx, fdir in ((1.0, "X+"), (-1.0, "X-")):
            fx = sx * (gw * 0.5 + 0.02)
            # Ground-floor center double timber warehouse door on East (+X) plaza face + flanking windows
            if sx > 0:
                add_framed_window(bm_g, GLASS, CREAM, (fx, 0.0, 1.90), 1.65, 2.55, facing=fdir, mullions=(1, 1), sill=False, mat_mullion=CREAM, door_mat=DARK)
                add_box(bm_g, GRANITE, (fx + 0.35, 0.0, 0.22), (0.75, 2.1, 0.44))  # granite doorstep
                for wy in (-gd * 0.30, gd * 0.30):
                    add_framed_window(bm_g, GLASS, CREAM, (fx, wy, 2.15), 1.15, 1.55, facing=fdir, mullions=(1, 1), sill=True, mat_mullion=DARK)
                    add_framed_window(bm_g, GLASS, CREAM, (fx, wy, 4.55), 1.15, 1.45, facing=fdir, mullions=(1, 1), sill=True, mat_mullion=DARK)
            else:
                for wy in (-gd * 0.26, gd * 0.26):
                    add_framed_window(bm_g, GLASS, CREAM, (fx, wy, 2.15), 1.25, 1.60, facing=fdir, mullions=(1, 1), sill=True, mat_mullion=DARK)
                    add_framed_window(bm_g, GLASS, CREAM, (fx, wy, 4.55), 1.25, 1.45, facing=fdir, mullions=(1, 1), sill=True, mat_mullion=DARK)

            # Iconic historic attic gable loft loading double-door + iron hoist beam under gable peak (bldg_03!)
            add_framed_window(bm_g, GLASS, CREAM, (fx + sx * 0.30, 0.0, roof_z + 1.15), 1.25, 1.55, facing=fdir, mullions=(1, 0), sill=True, mat_mullion=CREAM, door_mat=DARK)
            add_box(bm_g, DARK, (fx + sx * 0.65, 0.0, roof_z + 2.35), (1.15, 0.14, 0.14))  # protruding pulley hoist beam

        for sy, fdir in ((1.0, "Y+"), (-1.0, "Y-")):
            fy = sy * (gd * 0.5 + 0.02)
            for wx in (-gw * 0.24, gw * 0.24):
                add_framed_window(bm_g, GLASS, CREAM, (wx, fy, 2.15), 1.15, 1.55, facing=fdir, mullions=(1, 1), sill=True, mat_mullion=DARK)
                add_framed_window(bm_g, GLASS, CREAM, (wx, fy, 4.55), 1.15, 1.45, facing=fdir, mullions=(1, 1), sill=True, mat_mullion=DARK)

        # Box-project UVs in each granary's LOCAL space BEFORE transforming to world!
        apply_box_uvs(bm_g, tile_m=3.2)
        m_g = Matrix.Translation((gx, gy, gz)) @ Matrix.Rotation(ANG_GRID, 4, "Z")
        bmesh.ops.transform(bm_g, matrix=m_g, verts=bm_g.verts)

        # Merge into master granaries mesh preserving per-granary local UVs!
        uv_src = bm_g.loops.layers.uv.verify()
        uv_dst = bm_master.loops.layers.uv.verify()
        vmap = {}
        for v in bm_g.verts:
            vmap[v.index] = bm_master.verts.new(v.co)
        for f in bm_g.faces:
            nf = bm_master.faces.new([vmap[v.index] for v in f.verts])
            nf.material_index = f.material_index
            for k, lp in enumerate(f.loops):
                nf.loops[k][uv_dst].uv = lp[uv_src].uv
        bm_g.free()

    # Create object directly without overwriting the already-aligned per-granary UVs
    mesh = bpy.data.meshes.new("Landmark_TorinrantaGranaries")
    bm_master.normal_update()
    bm_master.to_mesh(mesh)
    bm_master.free()
    obj = bpy.data.objects.new("Landmark_TorinrantaGranaries", mesh)
    link_obj(obj, col)
    for m in mats:
        obj.data.materials.append(m)
    return obj


# ---------------------------------------------------------------------------
# 6. Vänmanninsaari Cultural Quarter: Oulu Theatre + Library Saari + Quay Bridge
# ---------------------------------------------------------------------------
def build_vanmanninsaari(col, M):
    objs = []

    # 6A. Oulu Theatre (-426.9, 171.9, 0.2), rot -30.0 deg
    # Matches theatre_waterfront.jpg, theatre_plaza.jpg, concept_05, bldg_04!
    mats_t = [M["concrete"], M["warm_glass"], M["dark_roof"], M["granite"], M["cream"]]
    CONC, GLASS, DARK, GRANITE, CREAM = range(5)

    bm = bmesh.new()
    # Tiered waterfront concrete/granite quay seawall plinth rising flush to promenade z = 1.50 (local z = 1.30)
    add_box(bm, GRANITE, (2.0, 0.0, -0.15), (58.0, 46.0, 2.90))
    add_box(bm, CONC, (3.0, 0.0, 1.38), (54.0, 42.0, 0.36))  # promenade deck (world z_top = 1.76)

    # Ground floor recessed glazed entrance & wrap-around piloti colonnade (z = 1.56 .. 5.2)
    add_box(bm, CONC, (-3.5, 0.0, 3.4), (35.0, 31.0, 3.6))
    add_box(bm, GLASS, (17.2, 0.0, 3.4), (6.5, 29.0, 3.4))  # glowing east ground lobby
    # West/Plaza-side glazed ground foyer colonnade (fixes blank west box in 02b!)
    add_box(bm, GLASS, (-21.1, 0.0, 3.4), (0.5, 26.0, 3.2))
    for gy_m in range(-12, 13, 2):
        add_box(bm, DARK, (-21.42, gy_m, 3.4), (0.16, 0.14, 3.25))
    add_box(bm, DARK, (-21.42, 0.0, 3.4), (0.16, 26.2, 0.14))
    # Dark curtain-wall mullion ribs on east ground-floor lobby glass
    for gy_m in range(-14, 15, 2):
        add_box(bm, DARK, (20.55, gy_m, 3.4), (0.18, 0.14, 3.45))
    add_box(bm, DARK, (20.55, 0.0, 3.4), (0.18, 29.2, 0.14))
    # Concrete piloti columns along East, West, North & South facades
    for py in range(-14, 15, 4):
        add_cyl(bm, CONC, (21.6, py, 3.4), 0.42, 3.7, segs=10)
        add_cyl(bm, CONC, (-22.6, py, 3.4), 0.40, 3.7, segs=10)
    for px in range(-18, 19, 6):
        add_cyl(bm, CONC, (px, 16.8, 3.4), 0.38, 3.7, segs=10)
        add_cyl(bm, CONC, (px, -16.8, 3.4), 0.38, 3.7, segs=10)

    # Dramatic Multi-Tier Cantilevered Board-Formed Concrete Slabs overhanging water & plaza!
    add_box(bm, CONC, (1.0, 0.0, 9.2), (47.0, 36.0, 8.2))
    # Deep projecting balcony slab + crisp architectural cornice reveals
    add_box(bm, CONC, (2.5, 0.0, 5.4), (48.0, 38.5, 0.72))
    add_box(bm, CREAM, (2.5, 0.0, 5.78), (48.4, 38.9, 0.16))
    add_box(bm, CONC, (1.5, 0.0, 13.45), (48.5, 37.8, 0.85))
    add_box(bm, DARK, (1.5, 0.0, 13.94), (48.7, 38.0, 0.16))
    # Secondary cantilevered wing overhanging the south/water channel
    add_box(bm, CONC, (9.5, -14.5, 9.6), (26.0, 12.0, 6.8))
    add_box(bm, CONC, (9.5, -14.5, 13.1), (27.0, 12.8, 0.65))
    # Stepped West brutalist cantilevered gallery wing + glazed ribbon windows (fixes blank 02b back!)
    add_box(bm, CONC, (-21.8, 4.0, 9.8), (6.5, 22.0, 5.8))
    add_box(bm, CONC, (-22.2, 4.0, 12.9), (7.2, 22.8, 0.55))
    add_box(bm, GLASS, (-25.15, 4.0, 9.8), (0.35, 19.0, 2.2))
    for wy_b in range(-5, 14, 2):
        add_box(bm, DARK, (-25.38, wy_b, 9.8), (0.18, 0.15, 2.3))
    add_box(bm, DARK, (-25.38, 4.0, 9.8), (0.18, 19.2, 0.15))
    # North plaza-facing ribbon window band (facing Library Saari across the plaza in 02b!)
    add_box(bm, GLASS, (4.0, 18.08, 9.6), (34.0, 0.35, 3.6))
    for nx_m in range(-12, 21, 3):
        add_box(bm, DARK, (nx_m, 18.32, 9.6), (0.16, 0.24, 3.7))
    for nz_m in (7.8, 9.6, 11.4):
        add_box(bm, DARK, (4.0, 18.32, nz_m), (34.2, 0.24, 0.16))

    # Iconic Full-Width Recessed Mullioned Foyer Curtain Wall facing East/Kauppatori (+X)
    add_box(bm, GLASS, (24.55, 0.0, 9.4), (0.45, 33.4, 7.2))
    for tz in (5.8, 7.6, 9.4, 11.2, 13.0):
        add_box(bm, DARK, (24.92, 0.0, tz), (0.42, 34.0, 0.22))
    for my in range(-16, 17, 2):
        add_box(bm, DARK, (24.92, my, 9.4), (0.38, 0.18, 7.4))
    # South waterfront glass ribbon with bold 3D dark mullions & horizontal transoms
    add_box(bm, GLASS, (11.0, -20.55, 9.4), (22.0, 0.35, 5.2))
    for tz in (7.0, 9.4, 11.8):
        add_box(bm, DARK, (11.0, -20.80, tz), (22.2, 0.30, 0.18))
    for mx in range(1, 22, 2):
        add_box(bm, DARK, (mx, -20.80, 9.4), (0.16, 0.30, 5.4))

    # Iconic Curved Elliptical Concrete Fly Tower (distinctive Oulu Theatre landmark!)
    res_fly = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=28, radius1=1.0, radius2=1.0, depth=10.2)
    m_fly = Matrix.Translation((-3.0, 1.0, 18.6)) @ Matrix.Diagonal((10.5, 13.8, 1.0, 1.0))
    bmesh.ops.transform(bm, matrix=m_fly, verts=res_fly["verts"])
    for v in res_fly["verts"]:
        for f in v.link_faces:
            f.material_index = CONC
            if len(f.verts) == 4:
                f.smooth = True
    res_rim = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=28, radius1=1.0, radius2=1.0, depth=0.55)
    bmesh.ops.transform(bm, matrix=Matrix.Translation((-3.0, 1.0, 23.85)) @ Matrix.Diagonal((10.8, 14.1, 1.0, 1.0)), verts=res_rim["verts"])
    for v in res_rim["verts"]:
        for f in v.link_faces:
            f.material_index = DARK

    # Sculptural waterfront & west plaza concrete terrace stairs + promenade railings
    add_box(bm, CONC, (25.2, -11.0, 3.2), (3.8, 9.5, 0.65), rot_x=math.radians(22))
    for st in range(5):
        add_box(bm, GRANITE, (-23.8 - st * 0.55, -10.5, 1.45 - st * 0.18), (0.65, 12.0, 0.24))
    add_box(bm, CONC, (-22.0, -10.5, 3.5), (7.5, 14.0, 3.8))  # rear service podium

    world_t = Matrix.Translation((-426.9, 171.9, 0.2)) @ Matrix.Rotation(math.radians(-30.0), 4, "Z")
    objs.append(create_mesh_obj("Landmark_OuluTheatre", bm, col, mats_t, uv_tile_m=4.5, world_matrix=world_t))

    # 6B. Oulu Central Library "Saari" (-378.6, 252.8, 0.2), rot -33.0 deg
    # Matches library_saari.jpg & concept_05!
    bm = bmesh.new()
    # Waterfront concrete/granite quay plinth flush with Vänmanninsaari promenade (world z_top = 1.65)
    add_box(bm, GRANITE, (0.0, 0.0, 0.0), (45.0, 37.0, 2.9))
    # Ground colonnade + recessed glazed ground lobby with dark mullion ribs (library_saari.jpg!)
    add_box(bm, CONC, (-2.0, 0.0, 3.0), (34.0, 28.0, 3.1))
    add_box(bm, GLASS, (16.5, 0.0, 3.0), (4.0, 26.0, 2.9))
    for py_m in range(-12, 13, 3):
        add_box(bm, DARK, (18.6, py_m, 3.0), (0.18, 0.14, 2.95))
    for py in range(-14, 15, 4):
        add_cyl(bm, CONC, (19.0, py, 3.0), 0.34, 3.3, segs=8)
    for px in range(-18, 19, 4):
        add_cyl(bm, CONC, (px, -15.2, 3.0), 0.34, 3.3, segs=8)
        add_cyl(bm, CONC, (px, 15.2, 3.0), 0.34, 3.3, segs=8)

    # Stepped Brutalist Concrete upper mass with crisp white panel spandrels & continuous ribbon windows (library_saari.jpg!)
    add_box(bm, CONC, (0.0, 0.0, 7.8), (40.0, 32.0, 6.8))
    for fz in (5.5, 7.7, 9.9):
        add_box(bm, CREAM, (0.0, 0.0, fz - 0.55), (40.7, 32.7, 1.06))  # crisp light precast spandrel band
        add_box(bm, GLASS, (0.0, 0.0, fz + 0.45), (40.25, 32.25, 1.00))  # recessed continuous ribbon window
        add_box(bm, DARK, (0.0, 0.0, fz + 0.45), (40.48, 32.48, 0.13))  # dark horizontal transom bar
    # Clean 3D vertical curtain-wall mullions on ALL 4 facades (zero clipping with angled wings!)
    for my in range(-15, 16, 2):
        add_box(bm, DARK, (20.32, my, 7.8), (0.24, 0.15, 6.8))
        add_box(bm, DARK, (-20.32, my, 7.8), (0.24, 0.15, 6.8))
    for mx in range(-18, 19, 2):
        add_box(bm, DARK, (mx, -16.32, 7.8), (0.15, 0.24, 6.8))
        add_box(bm, DARK, (mx, 16.32, 7.8), (0.15, 0.24, 6.8))

    # Top parapet & stepped upper reading-room lantern + rooftop clerestory skylights
    add_box(bm, CREAM, (0.0, 0.0, 11.4), (41.0, 33.0, 0.58))
    add_box(bm, CONC, (-3.0, 0.0, 13.2), (24.0, 22.0, 3.2))
    add_box(bm, GLASS, (9.1, 0.0, 13.2), (0.35, 18.0, 2.2))
    for ly_u in range(-8, 9, 2):
        add_box(bm, DARK, (9.36, ly_u, 13.2), (0.18, 0.14, 2.25))
    add_box(bm, DARK, (9.36, 0.0, 13.2), (0.18, 18.2, 0.14))

    # Waterfront East (+X) projecting glazed reading-gallery bay seated cleanly PROUD of x=20.4 (zero mullion clash!)
    add_box(bm, GLASS, (21.6, 0.0, 7.8), (2.1, 20.0, 6.4))
    for tz_w in (5.6, 7.8, 10.0):
        add_box(bm, CREAM, (21.7, 0.0, tz_w - 0.55), (2.35, 20.4, 0.85))
    for my_w in range(-9, 10, 2):
        add_box(bm, DARK, (22.72, my_w, 7.8), (0.18, 0.14, 6.5))
    add_box(bm, CREAM, (21.7, 0.0, 11.2), (2.5, 20.8, 0.45))

    world_l = Matrix.Translation((-378.6, 252.8, 0.2)) @ Matrix.Rotation(math.radians(-33.0), 4, "Z")
    objs.append(create_mesh_obj("Landmark_OuluLibrary", bm, col, mats_t, uv_tile_m=4.0, world_matrix=world_l))

    # 6C. Pedestrian Quay Bridge spanning FULL water channel from Vänmanninsaari Theatre promenade
    # (-402.0, 160.0) SE seamlessly DEEP into the Torinranta granite quay wall (-284.0, 126.0) (zero gap in 08b!)
    p_island = Vector((-402.0, 160.0, 1.16))
    p_mainland = Vector((-284.0, 126.0, 1.16))
    bridge_vec = p_mainland - p_island
    bridge_len = bridge_vec.length  # ~113.5 m continuous shore-to-shore span!
    bridge_mid = (p_island + p_mainland) * 0.5
    bridge_ang = math.atan2(bridge_vec.y, bridge_vec.x)

    bm = bmesh.new()
    # Continuous granite deck (top flush at z = 1.55 m with both island promenade & mainland seawall!)
    add_box(bm, GRANITE, (0.0, 0.0, 0.0), (bridge_len, 5.8, 0.78))
    add_box(bm, CREAM, (0.0, -2.85, 0.54), (bridge_len, 0.28, 0.44))
    add_box(bm, CREAM, (0.0, 2.85, 0.54), (bridge_len, 0.28, 0.44))
    # Solid granite shore abutments anchoring both ends cleanly into island & mainland quays
    for ax in (-bridge_len * 0.5 + 2.5, bridge_len * 0.5 - 2.5):
        add_box(bm, GRANITE, (ax, 0.0, -1.25), (6.5, 7.6, 2.6))
    # 7 pairs of granite piers reaching deep into estuary water along the full span
    for pi in range(-3, 4):
        px = pi * 14.5
        add_cyl(bm, GRANITE, (px, -2.15, -1.55), 0.62, 3.4, segs=8)
        add_cyl(bm, GRANITE, (px, 2.15, -1.55), 0.62, 3.4, segs=8)
        add_box(bm, GRANITE, (px, 0.0, -0.58), (1.35, 5.4, 0.55))  # transverse pier cap beam
    # Continuous crisp white pedestrian railings & posts along full span
    for sy in (-2.75, 2.75):
        add_box(bm, CREAM, (0.0, sy, 1.35), (bridge_len - 0.6, 0.14, 0.10))
        add_box(bm, CREAM, (0.0, sy, 0.98), (bridge_len - 0.6, 0.09, 0.07))
        for px in range(-52, 53, 8):
            add_box(bm, DARK, (px, sy, 0.95), (0.12, 0.12, 0.85))
    # Rhythmic waterfront bridge lanterns
    for px in (-42.0, -21.0, 0.0, 21.0, 42.0):
        for sy in (-2.75, 2.75):
            add_cyl(bm, DARK, (px, sy, 2.15), 0.07, 2.7, segs=5)
            add_box(bm, GLASS, (px, sy, 3.55), (0.32, 0.32, 0.34))

    world_b = Matrix.Translation((bridge_mid.x, bridge_mid.y, bridge_mid.z)) @ Matrix.Rotation(bridge_ang, 4, "Z")
    objs.append(create_mesh_obj("Landmark_VanmanniBridge", bm, col, mats_t, uv_tile_m=3.5, world_matrix=world_b))

    return objs


# ---------------------------------------------------------------------------
# 7. Secondary Landmarks: Lyseo, Franzén Bust, Rotuaari Ball, Castle + Bridge
# ---------------------------------------------------------------------------
def build_secondary_landmarks(col, M):
    objs = []

    # 7A. Oulun Lyseo Historic Gymnasium (65.2, 179.4, 5.34), rot -33.5 deg
    # Matches oulun_lyseo.jpg & bldg_06 (complete 2-story Empire windows on ALL wings & ground floor!)
    mats_ly = [M["cath_wall"], M["dark_roof"], M["cream"], M["warm_glass"], M["granite"], M["white"]]
    WALL, DARK, CREAM, GLASS, GRANITE, WHITE = range(6)
    bm = bmesh.new()

    # Dark rusticated granite basement plinth (deep-seated so zero floating!) + main golden-yellow 2-story body
    add_box(bm, GRANITE, (0.0, 0.0, 0.2), (38.0, 16.6, 2.4))
    add_box(bm, WALL, (0.0, 0.0, 5.6), (37.4, 16.0, 8.4))
    # South/East L-wing projection (from oulun_lyseo.jpg aerial!)
    add_box(bm, GRANITE, (11.5, -12.5, 0.2), (15.0, 12.0, 2.4))
    add_box(bm, WALL, (11.5, -12.5, 5.6), (14.4, 11.4, 8.4))

    # Crisp white stringcourse & eaves cornice bands wrapping BOTH main block & L-wing!
    add_box(bm, CREAM, (0.0, 0.0, 5.45), (38.0, 16.6, 0.30))
    add_box(bm, CREAM, (11.5, -12.5, 5.45), (15.0, 12.0, 0.30))
    add_box(bm, CREAM, (0.0, 0.0, 9.85), (38.4, 17.0, 0.46))
    add_box(bm, CREAM, (11.5, -12.5, 9.85), (15.2, 12.2, 0.46))

    # Dark standing-seam hipped roofs + twin classical front/rear triangular pediments + slender flagpoles!
    add_hipped_roof(bm, DARK, (0.0, 0.0, 10.05), 38.2, 16.8, 3.8, ridge_inset=5.0)
    add_hipped_roof(bm, DARK, (11.5, -12.5, 10.05), 15.0, 12.0, 3.2, ridge_inset=3.5)
    for px in (-8.5, 8.5):
        add_box(bm, WALL, (px, 8.15, 5.6), (4.6, 0.45, 8.4))
        add_pediment(bm, CREAM, WALL, (px, 8.2, 10.05), 5.2, 1.2, 1.55, facing="Y+")
        add_cyl(bm, WHITE, (px, 8.4, 13.8), 0.06, 4.6, segs=6)  # flagpole
    # South facade classical central pediment + flagpole (visible in 03d!)
    add_box(bm, WALL, (-6.0, -8.15, 5.6), (4.8, 0.42, 8.4))
    add_pediment(bm, CREAM, WALL, (-6.0, -8.2, 10.05), 5.4, 1.15, 1.55, facing="Y-")
    add_cyl(bm, WHITE, (-6.0, -8.4, 13.8), 0.06, 4.4, segs=6)
    # Rhythmic standing-seam chimneys
    for cx in (-13.0, 0.0, 13.0):
        add_box(bm, DARK, (cx, 0.0, 14.3), (1.1, 1.1, 1.8))
    add_box(bm, DARK, (11.5, -12.5, 13.6), (1.0, 1.0, 1.6))

    # COMPLETE 2-story rhythmic Empire white-framed windows on ALL facades & wings (fixes 03d blank walls!)
    # North facade (+Y, facing Linnankatu/Franzén Park): 7 bays x 2 stories (risalit windows proud at y=+8.38!)
    for wx in (-15.0, -10.0, -5.0, 0.0, 5.0, 10.0, 15.0):
        wy_n = 8.40 if (abs(wx - (-8.5)) < 2.2 or abs(wx - 8.5) < 2.2) else 8.02
        add_framed_window(bm, GLASS, CREAM, (wx, wy_n, 3.3), 1.45, 2.2, facing="Y+", mullions=(1, 1), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (wx, wy_n, 7.5), 1.55, 2.6, facing="Y+", mullions=(1, 2), sill=True, mat_mullion=DARK)
    # South facade (-Y main wing, x < 4 clear of L-wing): flanking bays + central pedimented Empire doorway & window!
    for wx in (-15.0, -10.5, -1.5, 2.5):
        add_framed_window(bm, GLASS, CREAM, (wx, -8.02, 3.3), 1.45, 2.2, facing="Y-", mullions=(1, 1), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (wx, -8.02, 7.5), 1.55, 2.6, facing="Y-", mullions=(1, 2), sill=True, mat_mullion=DARK)
    # Central South risalit bay (x=-6.0, proud front y=-8.38): grand Empire double portal door + granite steps + upper pedimented window!
    add_box(bm, CREAM, (-6.0, -8.38, 5.45), (5.0, 0.24, 0.30))  # wrap stringcourse across risalit
    add_box(bm, GRANITE, (-6.0, -8.85, 0.65), (3.4, 1.1, 1.4))  # granite entrance steps
    add_framed_window(bm, GLASS, CREAM, (-6.0, -8.38, 3.15), 2.10, 3.15, facing="Y-", arched=True, mullions=(1, 1), sill=False, mat_mullion=DARK, door_mat=DARK)
    add_framed_window(bm, GLASS, CREAM, (-6.0, -8.38, 7.5), 1.85, 2.75, facing="Y-", mullions=(2, 2), pediment=True, sill=True, mat_mullion=DARK)
    # West & East gable ends of main wing (both 1st & 2nd floor!)
    for wy in (-3.8, 3.8):
        add_framed_window(bm, GLASS, CREAM, (-18.72, wy, 3.3), 1.45, 2.2, facing="X-", mullions=(1, 1), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (-18.72, wy, 7.5), 1.50, 2.5, facing="X-", mullions=(1, 2), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (18.72, wy, 3.3), 1.45, 2.2, facing="X+", mullions=(1, 1), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (18.72, wy, 7.5), 1.50, 2.5, facing="X+", mullions=(1, 2), sill=True, mat_mullion=DARK)
    # L-wing (x in [4.3..18.7], y in [-18.2..-6.8]): complete 2-story windows on South, East & West!
    for wx in (7.0, 11.5, 16.0):
        add_framed_window(bm, GLASS, CREAM, (wx, -18.22, 3.3), 1.45, 2.2, facing="Y-", mullions=(1, 1), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (wx, -18.22, 7.5), 1.55, 2.6, facing="Y-", mullions=(1, 2), sill=True, mat_mullion=DARK)
    for wy in (-15.0, -10.5):
        add_framed_window(bm, GLASS, CREAM, (18.72, wy, 3.3), 1.40, 2.2, facing="X+", mullions=(1, 1), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (18.72, wy, 7.5), 1.45, 2.5, facing="X+", mullions=(1, 2), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (4.28, wy, 3.3), 1.40, 2.2, facing="X-", mullions=(1, 1), sill=True, mat_mullion=DARK)
        add_framed_window(bm, GLASS, CREAM, (4.28, wy, 7.5), 1.45, 2.5, facing="X-", mullions=(1, 2), sill=True, mat_mullion=DARK)

    world_ly = Matrix.Translation((65.2, 179.4, 5.34)) @ Matrix.Rotation(ANG_GRID, 4, "Z")
    objs.append(create_mesh_obj("Landmark_OulunLyseo", bm, col, mats_ly, uv_tile_m=4.0, world_matrix=world_ly))

    # 7B. Franzén Park Bust (94.0, 195.1, 5.38) + Classic White Park Benches (franzen_park.jpg)
    # Raised cleanly to actual Franzén Park lawn elevation z = 5.38 m (fixing 48cm burial!)
    mats_fr = [M["granite"], M["bronze"], M["white"]]
    bm = bmesh.new()
    add_cyl(bm, 0, (0.0, 0.0, 0.0), 2.5, 0.56, segs=8, rot_z=math.pi / 8.0)  # deep-seated granite plaza
    add_box(bm, 0, (0.0, 0.0, 0.55), (1.85, 1.85, 0.56))
    add_box(bm, 0, (0.0, 0.0, 1.75), (1.15, 1.15, 1.90))
    add_box(bm, 0, (0.0, 0.0, 2.78), (1.35, 1.35, 0.24))
    # Bronze Franzén Poet Bust (facing Cathedral / East-Southeast)
    add_cyl(bm, 1, (0.0, 0.0, 3.00), 0.36, 0.22, segs=12, r2=0.22)
    add_sphere(bm, 1, (0.0, 0.0, 3.32), 0.28, 0.44, 0.26, u_segs=12, v_segs=8)
    add_cyl(bm, 1, (0.0, 0.0, 3.55), 0.13, 0.22, segs=10)
    add_sphere(bm, 1, (0.02, 0.0, 3.78), 0.20, 0.18, 0.24, u_segs=12, v_segs=8)
    # Two iconic white slatted wooden Franzén Park benches seated cleanly ON TOP of lawn!
    for by in (-3.6, 3.6):
        add_box(bm, 2, (0.0, by, 0.46), (0.65, 2.1, 0.08))
        add_box(bm, 2, (-0.28, by, 0.86), (0.08, 2.1, 0.65), rot_y=math.radians(-12))
        for ly in (-0.9, 0.9):
            add_box(bm, 2, (0.0, by + ly, 0.24), (0.62, 0.09, 0.48))
    world_fr = Matrix.Translation((94.0, 195.1, 5.38)) @ Matrix.Rotation(ANG_GRID, 4, "Z")
    objs.append(create_mesh_obj("Landmark_FranzenBust", bm, col, mats_fr, smooth_mats={1}, uv_tile_m=2.0, world_matrix=world_fr))

    # 7C. Rotuaari Ball (-47.0, -122.6, 3.02) — Authentic Oulu Sculpted Granite Sphere + Stepped Plaza Benches!
    mats_rb = [M["granite"], M["dark_roof"], M["cream"], M["bronze"]]
    bm = bmesh.new()
    # Clean tiered granite fountain/plaza steps descending slightly below plaza so zero floating
    add_cyl(bm, 0, (0.0, 0.0, 0.02), 3.6, 0.44, segs=20)
    add_cyl(bm, 1, (0.0, 0.0, 0.34), 2.55, 0.24, segs=20)
    add_cyl(bm, 0, (0.0, 0.0, 0.72), 1.05, 0.60, segs=16, r2=0.82)
    # Authentic Nordic Speckled Granite Rotuaari Ball (2.3m diameter -> r=1.18m, sculpted granite NOT white ping-pong ball!)
    add_sphere(bm, 0, (0.0, 0.0, 2.12), 1.24, u_segs=24, v_segs=16, smooth=True)
    # Subtle recessed bronze/dark meridian carving bands matching Oulu's Rotuaarin Pallo sculpture
    add_cyl(bm, 1, (0.0, 0.0, 2.12), 1.245, 0.045, segs=24)
    # 4 surrounding classic pedestrian plaza benches (rotuaari_plaza.jpg)
    for k in range(4):
        a = k * (math.pi * 0.5) + math.pi * 0.25
        bx, by = math.cos(a) * 5.6, math.sin(a) * 5.6
        add_box(bm, 3, (bx, by, 0.46), (0.62, 2.2, 0.09), rot_z=a)
        add_box(bm, 1, (bx + math.cos(a) * 0.25, by + math.sin(a) * 0.25, 0.78), (0.08, 2.2, 0.55), rot_z=a)
        for loff in (-0.85, 0.85):
            lx = bx - math.sin(a) * loff
            ly = by + math.cos(a) * loff
            add_box(bm, 1, (lx, ly, 0.22), (0.52, 0.12, 0.46), rot_z=a)
    world_rb = Matrix.Translation((-47.0, -122.6, 3.02)) @ Matrix.Rotation(ANG_GRID, 4, "Z")
    objs.append(create_mesh_obj("Landmark_RotuaariBall", bm, col, mats_rb, smooth_mats={0}, uv_tile_m=2.0, world_matrix=world_rb))

    # 7D. Linnansaari Castle Bastion + Tähtitorni Observatory (1875) + Merikosken Sillat Multi-Arch Bridge
    # Matches tahtitorni_castle.jpg & bldg_06!
    mats_cb = [M["granite"], M["cream"], M["cityhall"], M["dark_roof"], M["warm_glass"], M["white"], M["bronze"]]
    GRAN, CRM, OCH, DRK, GLS, WHT, WOOD = range(7)
    bm = bmesh.new()

    # Rugged DARK Fieldstone Castle Bastion Rampart (Oulun Linna at (-160.0, 460.0)) (tahtitorni_castle.jpg!)
    m_bast = Matrix.Translation((-160.0, 460.0, 1.0)) @ Matrix.Rotation(math.radians(-20.0), 4, "Z")
    def bast_box(mat_i, lx, ly, lz, sx, sy, sz, rz=0.0):
        res = bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.transform(
            bm,
            matrix=m_bast @ Matrix.Translation((lx, ly, lz)) @ Matrix.Rotation(rz, 4, "Z") @ Matrix.Diagonal((sx, sy, sz, 1.0)),
            verts=res["verts"],
        )
        for v in res["verts"]:
            for f in v.link_faces:
                f.material_index = mat_i

    # Stepped battered rugged granite fieldstone bastion rampart (Mat_Granite masonry, matching corner buttresses & tahtitorni_castle.jpg!)
    res_b = bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=4, radius1=30.0, radius2=26.5, depth=5.8)
    bmesh.ops.transform(bm, matrix=m_bast @ Matrix.Translation((0.0, 0.0, 2.0)) @ Matrix.Rotation(math.pi * 0.25, 4, "Z") @ Matrix.Diagonal((1.0, 0.78, 1.0, 1.0)), verts=res_b["verts"])
    for v in res_b["verts"]:
        for f in v.link_faces:
            f.material_index = GRAN  # sunlit rugged Nordic granite masonry (fixes pitch-black DRK rampart in 03b!)
    # Granite rubble terrace cap deck + weathered granite retaining course
    bast_box(GRAN, 0.0, 0.0, 4.98, 37.6, 29.4, 0.36)
    for sx in (-18.4, 18.4):
        for sy in (-14.2, 14.2):
            bast_box(GRAN, sx, sy, 2.4, 2.6, 2.6, 5.2)  # corner fieldstone bastion buttresses

    # Iconic Continuous X-Braced Wooden Terrace Fence wrapping entire bastion deck perimeter (tahtitorni_castle.jpg!)
    fx_h, fy_h = 18.2, 14.1
    fz_base = 5.18
    for side_y in (-fy_h, fy_h):
        bast_box(OCH, 0.0, side_y, fz_base + 1.05, fx_h * 2.0, 0.16, 0.14)  # top timber rail
        bast_box(OCH, 0.0, side_y, fz_base + 0.15, fx_h * 2.0, 0.14, 0.12)  # bottom timber rail
        for px in range(-18, 19, 3):
            bast_box(OCH, px, side_y, fz_base + 0.60, 0.16, 0.16, 1.10)  # fence post
            if px < 18:
                # Diagonal X-brace crossbars between posts!
                for ang_y in (math.radians(38), math.radians(-38)):
                    res_x = bmesh.ops.create_cube(bm, size=1.0)
                    mx = m_bast @ Matrix.Translation((px + 1.5, side_y, fz_base + 0.60)) @ Matrix.Rotation(ang_y, 4, "Y") @ Matrix.Diagonal((0.10, 0.10, 1.45, 1.0))
                    bmesh.ops.transform(bm, matrix=mx, verts=res_x["verts"])
                    for v in res_x["verts"]:
                        for f in v.link_faces:
                            f.material_index = OCH
    for side_x in (-fx_h, fx_h):
        bast_box(OCH, side_x, 0.0, fz_base + 1.05, 0.16, fy_h * 2.0, 0.14)
        bast_box(OCH, side_x, 0.0, fz_base + 0.15, 0.14, fy_h * 2.0, 0.12)
        for py in range(-14, 15, 3):
            bast_box(OCH, side_x, py, fz_base + 0.60, 0.16, 0.16, 1.10)

    # Tähtitorni Wooden Observatory Tower & Flanking Cafe Veranda Pavilions (tahtitorni_castle.jpg!)
    cx, cy, cz = -160.0, 462.7, 6.15
    # Main octagonal cream/pale-ochre timber tower shaft + Gothic arched windows on all 8 sides!
    add_cyl(bm, CRM, (cx, cy, cz + 3.2), 4.6, 6.4, segs=8)
    for k in range(8):
        a = k * (math.tau / 8.0) + math.pi / 8.0
        wx, wy = cx + math.cos(a) * 4.30, cy + math.sin(a) * 4.30
        m_ow = Matrix.Translation((wx, wy, cz + 3.8)) @ Matrix.Rotation(a, 4, "Z")
        res_f = bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.transform(bm, matrix=m_ow @ Matrix.Diagonal((0.20, 1.25, 2.25, 1.0)), verts=res_f["verts"])
        for v in res_f["verts"]:
            for f in v.link_faces:
                f.material_index = OCH
        res_g = bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.transform(bm, matrix=m_ow @ Matrix.Translation((0.06, 0.0, 0.0)) @ Matrix.Diagonal((0.14, 0.92, 1.92, 1.0)), verts=res_g["verts"])
        for v in res_g["verts"]:
            for f in v.link_faces:
                f.material_index = GLS
    add_cyl(bm, OCH, (cx, cy, cz + 6.55), 5.3, 0.45, segs=8)  # overhanging gallery eaves
    add_cyl(bm, OCH, (cx, cy, cz + 7.25), 5.1, 1.1, segs=8)   # gallery balustrade
    # Panoramic glazed observatory lantern room at top with crisp mullions
    add_cyl(bm, GLS, (cx, cy, cz + 8.85), 3.6, 2.4, segs=8)
    for k in range(8):
        a = k * (math.tau / 8.0)
        add_box(bm, OCH, (cx + math.cos(a) * 3.55, cy + math.sin(a) * 3.55, cz + 8.85), (0.28, 0.28, 2.55))
    add_cyl(bm, DRK, (cx, cy, cz + 10.6), 4.8, 1.3, segs=8, r2=0.5)
    add_cyl(bm, WHT, (cx, cy, cz + 13.8), 0.10, 5.6, segs=6)

    # Low connecting wooden cafe hall + Twin flanking octagonal cafe veranda pavilions (tahtitorni_castle.jpg!)
    add_box(bm, CRM, (cx + 1.0, cy - 0.5, cz + 1.9), (12.0, 5.2, 3.8), rot_z=math.radians(-20.0))
    add_hipped_roof(bm, DRK, (cx + 1.0, cy - 0.5, cz + 3.8), 12.6, 5.8, 1.4, rot_z=math.radians(-20.0))
    for dx, dy in ((8.8, -3.2), (-8.2, 3.8)):
        px, py = cx + dx, cy + dy
        add_cyl(bm, CRM, (px, py, cz + 0.4), 3.6, 0.8, segs=8)
        for k in range(8):
            a = k * (math.tau / 8.0)
            add_cyl(bm, OCH, (px + math.cos(a) * 3.2, py + math.sin(a) * 3.2, cz + 2.0), 0.14, 2.8, segs=6)
        add_cyl(bm, DRK, (px, py, cz + 4.1), 4.2, 1.7, segs=8, r2=0.35)
        add_cyl(bm, WHT, (px, py, cz + 6.2), 0.08, 2.8, segs=6)

    # Merikosken Sillat Multi-Arch River Bridge (shifted slightly E to (-96.0, 482.0) so river piers clear Linnansaari!)
    m_br = Matrix.Translation((-96.0, 482.0, 3.5)) @ Matrix.Rotation(math.radians(-12.0), 4, "Z")

    def br_box(mat_i, lx, ly, lz, sx, sy, sz):
        res = bmesh.ops.create_cube(bm, size=1.0)
        bmesh.ops.transform(bm, matrix=m_br @ Matrix.Translation((lx, ly, lz)) @ Matrix.Diagonal((sx, sy, sz, 1.0)), verts=res["verts"])
        for v in res["verts"]:
            for f in v.link_faces:
                f.material_index = mat_i

    # Bridge roadway deck + side parapets + asphalt + crisp road lane markings (350 m long x 16 m wide)
    br_box(GRAN, 0.0, 0.0, 1.6, 16.0, 350.0, 1.4)
    br_box(CRM, -7.8, 0.0, 2.65, 0.65, 350.0, 0.95)
    br_box(CRM, 7.8, 0.0, 2.65, 0.65, 350.0, 0.95)
    br_box(DRK, 0.0, 0.0, 2.35, 14.2, 350.0, 0.12)  # asphalt road strip
    # Crisp white edge lines & center dashed lane markings on bridge deck!
    br_box(WHT, -6.4, 0.0, 2.43, 0.22, 344.0, 0.03)
    br_box(WHT,  6.4, 0.0, 2.43, 0.22, 344.0, 0.03)
    for dy_l in range(-162, 163, 12):
        br_box(WHT, 0.0, dy_l, 2.43, 0.22, 5.5, 0.03)

    # Solid sloped granite shore abutments at BOTH South Pokkitörmä mainland end & North Tuira shore end!
    for end_y in (-172.0, 172.0):
        br_box(GRAN, 0.0, end_y, -1.6, 20.0, 14.0, 7.8)
        br_box(CRM, 0.0, end_y, 2.25, 20.6, 14.6, 0.45)

    # 7 concrete river piers + 6 graceful arched underside spans!
    span_len = 52.0
    for pi in range(-3, 4):
        py = pi * span_len
        br_box(GRAN, 0.0, py, -2.4, 17.4, 4.4, 6.8)
        br_box(CRM, 0.0, py, 1.2, 18.0, 4.8, 0.6)
    for si in range(-3, 3):
        sy0 = si * span_len + 2.2
        sy1 = (si + 1) * span_len - 2.2
        arch_segs = 6
        for k in range(arch_segs):
            t0 = k / arch_segs
            t1 = (k + 1) / arch_segs
            ym = sy0 + (sy1 - sy0) * ((t0 + t1) * 0.5)
            seg_l = (sy1 - sy0) / arch_segs + 0.4
            arch_z = -2.2 + 2.8 * math.sin(math.pi * ((t0 + t1) * 0.5))
            sp_h = max(0.6, 1.2 - arch_z)
            br_box(GRAN, 0.0, ym, arch_z + sp_h * 0.5, 15.2, seg_l, sp_h)

    # Rhythmic bridge streetlamps glowing across the horizon
    for ly in range(-140, 141, 40):
        for sx in (-7.2, 7.2):
            br_box(DRK, sx, ly, 5.2, 0.24, 0.24, 5.4)
            br_box(GLS, sx * 0.92, ly, 7.8, 0.65, 0.42, 0.35)

    objs.append(create_mesh_obj("Landmark_OuluCastleAndBridge", bm, col, mats_cb, uv_tile_m=6.0))
    return objs


# ---------------------------------------------------------------------------
# QA: Track Clearance & Geometry Verification
# ---------------------------------------------------------------------------
def verify_track_clearance(col):
    if not os.path.exists(TRACK_META_PATH):
        print("[QA] track_meta.json not found — skipping clearance check.")
        return True
    with open(TRACK_META_PATH, "r", encoding="utf-8") as fp:
        meta = json.load(fp)
    # Convert Three.js [x, y, z] -> Blender (x, -z)
    track_pts = [(p["pos"][0], -p["pos"][2]) for p in meta["points"]]

    all_ok = True
    print("[QA] Track Centerline Clearance Check (requirement: > 9.50 m):")
    for obj in col.objects:
        if obj.type != "MESH":
            continue
        mw = obj.matrix_world
        min_d = 1e9
        for v in obj.data.vertices:
            co = mw @ v.co
            # Quick check against track points
            for tx, ty in track_pts:
                d2 = (co.x - tx) ** 2 + (co.y - ty) ** 2
                if d2 < min_d:
                    min_d = d2
        dist = math.sqrt(min_d)
        status = "OK" if dist > 9.5 else "WARNING (< 9.5m!)"
        if dist <= 9.5:
            all_ok = False
        print(f"  {obj.name:30s} | min_dist={dist:6.2f} m | {status}")
    return all_ok


def export_collection_glb(col, filepath):
    bpy.ops.object.select_all(action="DESELECT")
    for obj in col.objects:
        obj.select_set(True)
    bpy.ops.export_scene.gltf(
        filepath=filepath,
        use_selection=True,
        export_format="GLB",
        export_yup=True,
        export_apply=True,
        export_draco_mesh_compression_enable=False,
    )
    total_tris = 0
    total_polys = 0
    uv_ok = True
    print("[QA] Mesh & Triangle Report:")
    for o in col.objects:
        if o.type != "MESH":
            continue
        o.data.calc_loop_triangles()
        tris = len(o.data.loop_triangles)
        polys = len(o.data.polygons)
        has_uv = len(o.data.uv_layers) > 0
        if not has_uv:
            uv_ok = False
        total_tris += tris
        total_polys += polys
        print(f"  {o.name:30s} | polys={polys:5d} | tris={tris:5d} | uv={'YES' if has_uv else 'NO'}")
    size_kb = os.path.getsize(filepath) / 1024.0
    print(f"[Export] {os.path.basename(filepath)} | objects={len(col.objects)} | polys={total_polys} | tris={total_tris} | uv_all={uv_ok} | size={size_kb:.1f} KB")
    return total_tris


def main():
    reset_scene()
    col_lm = get_or_create_collection("OuluLandmarks")
    mats = build_materials()

    build_cathedral(col_lm, mats)
    build_city_hall(col_lm, mats)
    build_market_hall(col_lm, mats)
    build_toripolliisi(col_lm, mats)
    build_granaries(col_lm, mats)
    build_vanmanninsaari(col_lm, mats)
    build_secondary_landmarks(col_lm, mats)

    # Verify required material names
    req_mats = [
        "Mat_CathedralWall",
        "Mat_CopperDome",
        "Mat_MarketHallRed",
        "Mat_GranaryRed",
        "Mat_TheatreConcrete",
        "Mat_CityHallOchre",
        "Mat_WarmGlass",
        "Mat_DarkRoof",
        "Mat_CreamTrim",
        "Mat_Bronze",
        "Mat_Granite",
        "Mat_GildedGold",
        "Mat_LandmarkWhite",
    ]
    missing = [m for m in req_mats if m not in bpy.data.materials]
    print(f"[QA] Required Materials: {len(req_mats) - len(missing)}/{len(req_mats)} present" + (f" (MISSING: {missing})" if missing else " (ALL OK)"))

    verify_track_clearance(col_lm)

    blend_path = os.path.join(SCENES_DIR, "oulu_landmarks.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)
    print(f"[Save] Saved {blend_path}")

    glb_path = os.path.join(MODELS_DIR, "oulu_landmarks.glb")
    export_collection_glb(col_lm, glb_path)


if __name__ == "__main__":
    main()
