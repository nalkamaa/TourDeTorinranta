"""
Headless Blender 5.2 script to build Route #1 (Torinranta, Cathedral & City Hall GP)
in Oulu, Finland: upgraded street-circuit track dressing, 317+ real OpenStreetMap
city buildings with pitched/hipped roofs & rooftop details, UV-mapped cobblestone
plazas, park gravel paths, granite seawall & wooden waterfront pier, and organic
instanced Nordic props.

Note: Hero landmarks (`public/models/oulu_landmarks.glb`) are built separately by
`blender/build_landmarks.py`.

Outputs:
  - blender/scenes/oulu_course.blend
  - public/models/oulu_track.glb
  - public/models/oulu_city.glb
  - public/models/oulu_props.glb
  - public/track_meta.json (pre-converted to Three.js Y-up: (x, z, -y))
"""

import json
import math
import os
import sys
import random
import bpy
import bmesh
from mathutils import Vector, Matrix

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import facades  # noqa: E402
import street_life  # noqa: E402

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, ".."))
SCENES_DIR = os.path.join(PROJECT_ROOT, "blender", "scenes")
MODELS_DIR = os.path.join(PROJECT_ROOT, "public", "models")
PUBLIC_DIR = os.path.join(PROJECT_ROOT, "public")
OSM_PARSED_PATH = os.path.join(PROJECT_ROOT, "docs", "scene-plan", "data", "oulu_osm_parsed.json")

os.makedirs(SCENES_DIR, exist_ok=True)
os.makedirs(MODELS_DIR, exist_ok=True)

random.seed(42)

CITY_RINGS = []  # building footprints
CITY_PARKS = []  # ((x, y), (size x, size y), angle)
ISLAND_HOUSES = []  # (x, y) of cottages and far-bank blocks, kept free of forest


def b2t_vec(x, y, z):
    return [round(float(x), 4), round(float(z), 4), round(float(-y), 4)]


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
    if hasattr(mat, "use_nodes") and not mat.use_nodes:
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


def create_mesh_obj(name, bm, col, mat=None, smooth=False):
    mesh = bpy.data.meshes.new(name)
    bm.normal_update()
    bm.to_mesh(mesh)
    bm.free()
    if smooth:
        for p in mesh.polygons:
            p.use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    link_obj(obj, col)
    if mat is not None:
        if isinstance(mat, list):
            for m in mat:
                obj.data.materials.append(m)
        else:
            obj.data.materials.append(mat)
    return obj


# ---------------------------------------------------------------------------
# Track centerline spline (real Oulu Route #1 projected to local meters)
# ---------------------------------------------------------------------------
RAW_WAYPOINTS = [
    ("Kauppatori (Start/Finish)", -293.9,   11.1, 1.5,  0.0),   # 0: Start
    ("Rantakatu x Ojakatu",       -158.5,  225.2, 2.0, 16.0),   # 1: T1
    ("Aleksanterinkatu x Ojakatu",-100.2,  187.3, 3.2, 16.0),   # 2: T2
    ("Pokkitorma",                 -49.4,  298.8, 5.2, 18.0),   # 3: T3
    ("Oulu Cathedral",             174.5,  226.3, 5.5, 28.0),   # 4: T4
    ("Uusikatu x Linnankatu",      353.6,  110.4, 5.0, 18.0),   # 5: T5
    ("Uusikatu x Hallituskatu",    232.8,  -95.9, 4.5, 18.0),   # 6: T6
    ("Hallituskatu @ City Hall",    43.7,   14.5, 4.2, 24.0),   # 7: City Hall
    ("Torikatu x Hallituskatu",    -37.1,   83.6, 3.6, 16.0),   # 8: T7
    ("Torikatu x Saaristonkatu",  -206.0, -186.2, 2.6, 18.0),   # 9: T8
    ("Rantakatu x Saaristonkatu", -355.0,  -87.0, 1.6, 18.0),   # 10: T9
]


def build_filleted_loop(waypoints, samples_target=460):
    n = len(waypoints)
    poly = []

    for i in range(n):
        _, px, py, pz, r = waypoints[i]
        _, ax, ay, az, _ = waypoints[(i - 1) % n]
        _, bx, by, bz, _ = waypoints[(i + 1) % n]

        p = Vector((px, py, pz))
        va = Vector((ax - px, ay - py, 0.0))
        vb = Vector((bx - px, by - py, 0.0))
        la = va.length
        lb = vb.length
        va.normalize()
        vb.normalize()

        dot = max(-0.999, min(0.999, va.dot(vb)))
        angle = math.acos(dot)

        if r <= 0.1 or angle > math.radians(174):
            poly.append(p)
            continue

        tan_half = math.tan(angle / 2.0)
        if tan_half < 1e-4:
            poly.append(p)
            continue
        t_dist = r / tan_half
        max_t = 0.42 * min(la, lb)
        if t_dist > max_t:
            t_dist = max_t
            r = t_dist * tan_half

        p_enter = Vector((px + va.x * t_dist, py + va.y * t_dist, pz + (az - pz) * (t_dist / la)))
        p_exit = Vector((px + vb.x * t_dist, py + vb.y * t_dist, pz + (bz - pz) * (t_dist / lb)))

        bis = va + vb
        if bis.length < 1e-5:
            poly.append(p)
            continue
        bis.normalize()
        center_dist = r / math.sin(angle / 2.0)
        cx = px + bis.x * center_dist
        cy = py + bis.y * center_dist

        a0 = math.atan2(p_enter.y - cy, p_enter.x - cx)
        a1 = math.atan2(p_exit.y - cy, p_exit.x - cx)
        da = (a1 - a0 + math.pi) % (2.0 * math.pi) - math.pi

        arc_steps = max(6, int(abs(da) * r / 2.2))
        for k in range(arc_steps + 1):
            frac = k / arc_steps
            ang = a0 + da * frac
            ax_pt = cx + r * math.cos(ang)
            ay_pt = cy + r * math.sin(ang)
            az_pt = p_enter.z + (p_exit.z - p_enter.z) * frac
            poly.append(Vector((ax_pt, ay_pt, az_pt)))

    cum = [0.0]
    for i in range(len(poly)):
        p0 = poly[i]
        p1 = poly[(i + 1) % len(poly)]
        cum.append(cum[-1] + (p1 - p0).length)
    total_len = cum[-1]

    resampled = []
    step = total_len / samples_target
    idx = 0
    for s_i in range(samples_target):
        target_s = s_i * step
        while idx + 1 < len(poly) and cum[idx + 1] < target_s:
            idx += 1
        seg_len = cum[idx + 1] - cum[idx]
        t = (target_s - cum[idx]) / seg_len if seg_len > 1e-6 else 0.0
        p0 = poly[idx]
        p1 = poly[(idx + 1) % len(poly)]
        resampled.append(p0.lerp(p1, t))

    n_pts = len(resampled)
    smooth_z = []
    for i in range(n_pts):
        z_avg = sum(resampled[(i + k) % n_pts].z for k in (-3, -2, -1, 0, 1, 2, 3)) / 7.0
        smooth_z.append(z_avg)
    for i in range(n_pts):
        resampled[i].z = smooth_z[i]

    frames = []
    s_acc = 0.0
    for i in range(n_pts):
        p_prev = resampled[(i - 1) % n_pts]
        p_curr = resampled[i]
        p_next = resampled[(i + 1) % n_pts]
        if i > 0:
            s_acc += (p_curr - p_prev).length
        tang = p_next - p_prev
        tang_2d = Vector((tang.x, tang.y, 0.0)).normalized()
        right_2d = Vector((tang_2d.y, -tang_2d.x, 0.0)).normalized()

        t0 = Vector((p_curr.x - p_prev.x, p_curr.y - p_prev.y, 0.0)).normalized()
        t1 = Vector((p_next.x - p_curr.x, p_next.y - p_curr.y, 0.0)).normalized()
        cross_z = t0.x * t1.y - t0.y * t1.x
        dot_t = max(-1.0, min(1.0, t0.dot(t1)))
        dtheta = math.copysign(math.acos(dot_t), cross_z)
        ds = (p_next - p_curr).length
        curv = dtheta / max(ds, 0.5)

        frames.append({"pos": p_curr, "tang": tang_2d, "right": right_2d, "s": s_acc, "curv": curv})

    total_len = s_acc + (resampled[0] - resampled[-1]).length
    return frames, total_len


def min_dist_to_track(x, y, frames):
    best = 1e9
    for f in frames:
        dx = x - f["pos"].x
        dy = y - f["pos"].y
        d2 = dx * dx + dy * dy
        if d2 < best:
            best = d2
    return math.sqrt(best)


def nearest_frame(x, y, frames):
    best_i = 0
    best = 1e9
    for idx, f in enumerate(frames):
        dx = x - f["pos"].x
        dy = y - f["pos"].y
        d2 = dx * dx + dy * dy
        if d2 < best:
            best = d2
            best_i = idx
    return best_i, math.sqrt(best)


# ---------------------------------------------------------------------------
# UV-aware primitive helpers
# ---------------------------------------------------------------------------
def ensure_uv(bm):
    uv = bm.loops.layers.uv.active
    if uv is None:
        uv = bm.loops.layers.uv.new("UVMap")
    return uv


def apply_box_uvs(faces, uv_layer, scale=4.0):
    """Assign world-meter box-projected UVs so PBR materials tile cleanly."""
    for f in faces:
        n = f.normal
        ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
        for loop in f.loops:
            co = loop.vert.co
            if az >= ax and az >= ay:
                loop[uv_layer].uv = (co.x / scale, co.y / scale)
            elif ax >= ay:
                loop[uv_layer].uv = (co.y / scale, co.z / scale)
            else:
                loop[uv_layer].uv = (co.x / scale, co.z / scale)


def add_box_bm(bm, mat_idx, center, size, rot_z=0.0, uv_scale=None, rot_y=0.0):
    res = bmesh.ops.create_cube(bm, size=1.0)
    m = (
        Matrix.Translation(center)
        @ Matrix.Rotation(rot_z, 4, "Z")
        @ Matrix.Rotation(rot_y, 4, "Y")
        @ Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    )
    bmesh.ops.transform(bm, matrix=m, verts=res["verts"])
    faces = set()
    for v in res["verts"]:
        for f in v.link_faces:
            f.material_index = mat_idx
            faces.add(f)
    if uv_scale is not None:
        uv = ensure_uv(bm)
        for f in faces:
            f.normal_update()
        apply_box_uvs(faces, uv, scale=uv_scale)
    return faces


def add_gable_roof_bm(bm, mat_idx, center, size_xy_h, rot_z=0.0, uv_scale=6.0):
    lx, ly, h = size_xy_h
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
    face_defs = [
        (vs[0], vs[1], vs[5], vs[4]),
        (vs[2], vs[3], vs[4], vs[5]),
        (vs[3], vs[0], vs[4]),
        (vs[1], vs[2], vs[5]),
        (vs[0], vs[3], vs[2], vs[1]),
    ]
    uv = ensure_uv(bm)
    created = []
    for fp in face_defs:
        f = bm.faces.new(fp)
        f.material_index = mat_idx
        f.normal_update()
        created.append(f)
    apply_box_uvs(created, uv, scale=uv_scale)
    return created


def add_hipped_roof_bm(bm, mat_idx, center, size_xy_h, rot_z=0.0, hip_ratio=0.55, uv_scale=6.0):
    """Build a crisp Nordic hipped roof aligned along local X (length >= width)."""
    lx, ly, h = size_xy_h
    hx, hy = lx * 0.5, ly * 0.5
    ridge_half = max(0.0, hx - hy * hip_ratio)
    m = Matrix.Translation(center) @ Matrix.Rotation(rot_z, 4, "Z")
    uv = ensure_uv(bm)
    created = []

    if ridge_half < 0.35:
        # Pyramid hip roof
        pts = [
            Vector((-hx, -hy, 0.0)),
            Vector((hx, -hy, 0.0)),
            Vector((hx, hy, 0.0)),
            Vector((-hx, hy, 0.0)),
            Vector((0.0, 0.0, h)),
        ]
        vs = [bm.verts.new(m @ p) for p in pts]
        for fp in (
            (vs[0], vs[1], vs[4]),
            (vs[1], vs[2], vs[4]),
            (vs[2], vs[3], vs[4]),
            (vs[3], vs[0], vs[4]),
        ):
            f = bm.faces.new(fp)
            f.material_index = mat_idx
            f.normal_update()
            created.append(f)
    else:
        pts = [
            Vector((-hx, -hy, 0.0)),
            Vector((hx, -hy, 0.0)),
            Vector((hx, hy, 0.0)),
            Vector((-hx, hy, 0.0)),
            Vector((-ridge_half, 0.0, h)),
            Vector((ridge_half, 0.0, h)),
        ]
        vs = [bm.verts.new(m @ p) for p in pts]
        for fp in (
            (vs[0], vs[1], vs[5], vs[4]),
            (vs[2], vs[3], vs[4], vs[5]),
            (vs[3], vs[0], vs[4]),
            (vs[1], vs[2], vs[5]),
        ):
            f = bm.faces.new(fp)
            f.material_index = mat_idx
            f.normal_update()
            created.append(f)

    apply_box_uvs(created, uv, scale=uv_scale)
    return created


def add_cyl_bm(bm, mat_idx, center, radius, depth, segs=10, rot_z=0.0, radius2=None, uv_scale=None):
    r2 = radius if radius2 is None else radius2
    res = bmesh.ops.create_cone(
        bm, cap_ends=True, cap_tris=False, segments=segs, radius1=radius, radius2=r2, depth=depth
    )
    m = Matrix.Translation(center) @ Matrix.Rotation(rot_z, 4, "Z")
    bmesh.ops.transform(bm, matrix=m, verts=res["verts"])
    faces = set()
    for v in res["verts"]:
        for f in v.link_faces:
            f.material_index = mat_idx
            faces.add(f)
    if uv_scale is not None:
        uv = ensure_uv(bm)
        for f in faces:
            f.normal_update()
        apply_box_uvs(faces, uv, scale=uv_scale)
    return faces


def add_tube_segment_bm(bm, mat_idx, p0, p1, r0, r1, segs=6, cap=False):
    """Add a tapered cylindrical branch/tube between 3D points p0 and p1."""
    vec = p1 - p0
    length = vec.length
    if length < 1e-4:
        return set()
    z_axis = vec.normalized()
    ref = Vector((1.0, 0.0, 0.0)) if abs(z_axis.z) > 0.92 else Vector((0.0, 0.0, 1.0))
    x_axis = ref.cross(z_axis).normalized()
    y_axis = z_axis.cross(x_axis).normalized()

    ring0, ring1 = [], []
    for k in range(segs):
        ang = (k / segs) * math.tau
        ca, sa = math.cos(ang), math.sin(ang)
        d = x_axis * ca + y_axis * sa
        ring0.append(bm.verts.new(p0 + d * r0))
        ring1.append(bm.verts.new(p1 + d * r1))

    uv = ensure_uv(bm)
    faces = set()
    for k in range(segs):
        kn = (k + 1) % segs
        f = bm.faces.new((ring0[k], ring0[kn], ring1[kn], ring1[k]))
        f.material_index = mat_idx
        u0, u1 = k / segs, (k + 1) / segs
        f.loops[0][uv].uv = (u0, p0.z * 0.45)
        f.loops[1][uv].uv = (u1, p0.z * 0.45)
        f.loops[2][uv].uv = (u1, p1.z * 0.45)
        f.loops[3][uv].uv = (u0, p1.z * 0.45)
        faces.add(f)
    if cap:
        fc = bm.faces.new(ring1)
        fc.material_index = mat_idx
        faces.add(fc)
    return faces


# ---------------------------------------------------------------------------
# 1. Track Geometry, Street Dressing, Braking Boards, Gantry & Grandstands
# ---------------------------------------------------------------------------
def build_track(frames, total_len, col_track):
    half_w = 6.0
    sidewalk_w = 2.4
    curb_h = 0.15
    barrier_offset = 6.65

    mat_asphalt = make_mat("Mat_Asphalt", (0.14, 0.145, 0.155), roughness=0.70)
    mat_line = make_mat("Mat_RoadLine", (0.91, 0.89, 0.83), roughness=0.52)
    mat_sidewalk = make_mat("Mat_Sidewalk", (0.40, 0.38, 0.36), roughness=0.84)
    mat_granite_curb = make_mat("Mat_GraniteCurb", (0.48, 0.46, 0.44), roughness=0.76)
    mat_kerb_red = make_mat("Mat_KerbRed", (0.82, 0.12, 0.10), roughness=0.56)
    mat_kerb_white = make_mat("Mat_KerbWhite", (0.93, 0.91, 0.87), roughness=0.56)
    mat_skid = make_mat("Mat_BrakeSkid", (0.055, 0.056, 0.062), roughness=0.88)
    mat_barrier_conc = make_mat("Mat_BarrierConcrete", (0.56, 0.54, 0.51), roughness=0.84)
    mat_barrier_rail = make_mat("Mat_BarrierRail", (0.76, 0.78, 0.81), roughness=0.34, metallic=0.78)
    mat_barrier_accent = make_mat("Mat_BarrierAccent", (0.88, 0.24, 0.10), roughness=0.45)
    mat_catch_fence = make_mat("Mat_CatchFence", (0.24, 0.26, 0.29), roughness=0.45, metallic=0.75)
    mat_checker = make_mat("Mat_Checkered", (0.93, 0.93, 0.92), roughness=0.48)
    mat_checker_blk = make_mat("Mat_CheckeredBlack", (0.05, 0.05, 0.06), roughness=0.48)
    mat_gantry = make_mat("Mat_GantrySteel", (0.15, 0.16, 0.19), roughness=0.38, metallic=0.82)
    mat_gantry_fascia = make_mat("Mat_GantryFascia", (0.10, 0.11, 0.13), roughness=0.42, metallic=0.25)
    mat_gantry_glow = make_mat(
        "Mat_GantryGlow", (1.0, 0.22, 0.14), roughness=0.18,
        emission_color=(1.0, 0.20, 0.10), emission_strength=4.2
    )
    mat_gantry_green = make_mat(
        "Mat_GantryLightGreen", (0.15, 1.0, 0.35), roughness=0.18,
        emission_color=(0.12, 1.0, 0.32), emission_strength=4.0
    )
    mat_sign_chev = make_mat(
        "Mat_SignChevron", (1.0, 0.55, 0.10), roughness=0.30,
        emission_color=(1.0, 0.52, 0.08), emission_strength=2.2
    )
    mat_brake_100 = make_mat(
        "Mat_BrakeBoard100", (0.94, 0.92, 0.86), roughness=0.35,
        emission_color=(0.95, 0.85, 0.65), emission_strength=0.35
    )
    mat_brake_50 = make_mat(
        "Mat_BrakeBoard50", (0.92, 0.26, 0.12), roughness=0.35,
        emission_color=(1.0, 0.32, 0.14), emission_strength=0.55
    )
    mat_stand_seat = make_mat("Mat_GrandstandSeats", (0.18, 0.32, 0.54), roughness=0.62)
    mat_crowd_accent = make_mat("Mat_CrowdAccent", (0.76, 0.58, 0.34), roughness=0.72)

    n = len(frames)

    def between(i, t):
        """Position and right vector a fraction t past frame i, on the smooth centre line."""
        p0, p1, p2, p3 = (frames[(i + k) % n]["pos"] for k in (-1, 0, 1, 2))
        pos = 0.5 * (2 * p1 + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (3 * p1 - p0 - 3 * p2 + p3) * t ** 3)
        return pos, frames[i]["right"].lerp(frames[(i + 1) % n]["right"], t).normalized()

    def build_road(name, offsets_and_z, mat, uv_scale_v, substeps=4):
        """The asphalt. Its middle follows the smooth centre line, so tyre marks have no elbows in bends;
        the outer edges stay straight between frames to meet the kerbstones."""
        bm = bmesh.new()
        uv_layer = bm.loops.layers.uv.new("UVMap")
        cols = len(offsets_and_z)
        rings = []
        for i in range(n):
            f0, f1 = frames[i], frames[(i + 1) % n]
            s1 = f1["s"] if i + 1 < n else total_len
            for k in range(substeps):
                t = k / substeps
                pos, right = between(i, t)
                row = []
                for c, (lat, dz) in enumerate(offsets_and_z):
                    if c in (0, cols - 1):
                        q = (f0["pos"] + f0["right"] * lat).lerp(f1["pos"] + f1["right"] * lat, t)
                    else:
                        q = pos + right * lat
                    row.append(bm.verts.new((q.x, q.y, f0["pos"].z * (1 - t) + f1["pos"].z * t + dz)))
                rings.append((row, f0["s"] * (1 - t) + s1 * t))
        for i, (r0, s0) in enumerate(rings):
            r1, s1 = rings[(i + 1) % len(rings)]
            if i + 1 == len(rings):
                s1 = total_len
            for c in range(cols - 1):
                face = bm.faces.new((r0[c], r0[c + 1], r1[c + 1], r1[c]))
                u0, u1 = c / (cols - 1), (c + 1) / (cols - 1)
                for lp, uv in zip(face.loops, ((u0, s0), (u1, s0), (u1, s1), (u0, s1))):
                    lp[uv_layer].uv = (uv[0], uv[1] * uv_scale_v)
        return create_mesh_obj(name, bm, col_track, mat, smooth=True)

    def build_ribbon(name, offsets_and_z, mat, uv_scale_v=0.08, uv_scale_u=None, smooth=True):
        bm = bmesh.new()
        uv_layer = bm.loops.layers.uv.new("UVMap")
        cols = len(offsets_and_z)
        # Precompute cumulative profile arc length for clean U mapping when uv_scale_u is given
        u_coords = [0.0]
        for c in range(1, cols):
            dl = offsets_and_z[c][0] - offsets_and_z[c - 1][0]
            dz = offsets_and_z[c][1] - offsets_and_z[c - 1][1]
            u_coords.append(u_coords[-1] + math.hypot(dl, dz))
        total_u = max(u_coords[-1], 1e-4)

        rings = []
        for i in range(n):
            f = frames[i]
            row = []
            for lat, dz in offsets_and_z:
                p = f["pos"] + f["right"] * lat
                v = bm.verts.new((p.x, p.y, f["pos"].z + dz))
                row.append(v)
            rings.append(row)
        for i in range(n):
            r0 = rings[i]
            r1 = rings[(i + 1) % n]
            s0 = frames[i]["s"]
            s1 = frames[(i + 1) % n]["s"] if i + 1 < n else total_len
            for c in range(cols - 1):
                face = bm.faces.new((r0[c], r0[c + 1], r1[c + 1], r1[c]))
                if uv_scale_u is not None:
                    u0 = u_coords[c] * uv_scale_u
                    u1 = u_coords[c + 1] * uv_scale_u
                else:
                    u0 = c / (cols - 1)
                    u1 = (c + 1) / (cols - 1)
                v0 = s0 * uv_scale_v
                v1 = s1 * uv_scale_v
                face.loops[0][uv_layer].uv = (u0, v0)
                face.loops[1][uv_layer].uv = (u1, v0)
                face.loops[2][uv_layer].uv = (u1, v1)
                face.loops[3][uv_layer].uv = (u0, v1)
        return create_mesh_obj(name, bm, col_track, mat, smooth=smooth)

    # Crowned 12m road asphalt ribbon (smooth camber profile)
    build_road(
        "Track_Asphalt",
        [(-half_w, 0.0), (-half_w * 0.5, 0.022), (0.0, 0.032), (half_w * 0.5, 0.022), (half_w, 0.0)],
        mat_asphalt, uv_scale_v=0.10,
    )

    # Beveled Nordic granite curbstone profiles on left & right road edges
    build_ribbon(
        "Track_Curb_L",
        [(-half_w - 0.24, curb_h), (-half_w - 0.06, curb_h), (-half_w - 0.02, curb_h - 0.03), (-half_w, 0.0)],
        mat_granite_curb, uv_scale_v=0.25, uv_scale_u=0.5, smooth=False,
    )
    build_ribbon(
        "Track_Curb_R",
        [(half_w, 0.0), (half_w + 0.02, curb_h - 0.03), (half_w + 0.06, curb_h), (half_w + 0.24, curb_h)],
        mat_granite_curb, uv_scale_v=0.25, uv_scale_u=0.5, smooth=False,
    )

    # Sidewalks behind granite curbstones
    build_ribbon(
        "Track_Sidewalk_L",
        [(-half_w - sidewalk_w, curb_h + 0.02), (-half_w - 0.24, curb_h)],
        mat_sidewalk, uv_scale_v=0.16, uv_scale_u=0.25, smooth=False,
    )
    build_ribbon(
        "Track_Sidewalk_R",
        [(half_w + 0.24, curb_h), (half_w + sidewalk_w, curb_h + 0.02)],
        mat_sidewalk, uv_scale_v=0.16, uv_scale_u=0.25, smooth=False,
    )

    # Crisp edge lines
    build_ribbon("Track_EdgeLine_L", [(-half_w + 0.24, 0.014), (-half_w + 0.40, 0.017)], mat_line, smooth=True)
    build_ribbon("Track_EdgeLine_R", [(half_w - 0.40, 0.017), (half_w - 0.24, 0.014)], mat_line, smooth=True)

    # Locate exact frame indices for each named waypoint (T1..T9 + City Hall)
    wp_frames = {}
    for w_i, wp in enumerate(RAW_WAYPOINTS):
        fi, _ = nearest_frame(wp[1], wp[2], frames)
        wp_frames[w_i] = fi

    # Track crosswalk & start/finish exclusion zones so center dashes NEVER slice through crosswalks (04)!
    crosswalk_wps = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    dash_exclude = {0, 1, n - 1, n - 2}
    for w_i in crosswalk_wps:
        ci = (wp_frames[w_i] - 7 + n) % n
        for off in (-1, 0, 1):
            dash_exclude.add((ci + off + n) % n)

    # Center dashed line (cleanly interrupted at zebra crosswalks & start/finish line!)
    bm_dash = bmesh.new()
    for i in range(0, n, 4):
        for j in (0, 1):
            idx0 = (i + j) % n
            idx1 = (i + j + 1) % n
            if idx0 in dash_exclude or idx1 in dash_exclude:
                continue
            # The frames are ~4 m apart: curve the paint between them, or a dash in a bend has an elbow.
            substeps = 4
            rows = []
            for s_i in range(substeps + 1):
                pos, right = between(idx0, s_i / substeps)
                pos.z = frames[idx0]["pos"].z + (frames[idx1]["pos"].z - frames[idx0]["pos"].z) * s_i / substeps
                rows.append([pos + right * o + Vector((0, 0, 0.038)) for o in (-0.09, 0.09)])
            for r0, r1 in zip(rows, rows[1:]):
                bm_dash.faces.new([bm_dash.verts.new(p) for p in (r0[0], r0[1], r1[1], r1[0])])
    create_mesh_obj("Track_CenterDash", bm_dash, col_track, mat_line)

    # Painted white zebra crosswalk strips before major turns & intersections
    bm_cw = bmesh.new()
    uv_cw = bm_cw.loops.layers.uv.new("UVMap")
    for w_i in crosswalk_wps:
        ci = (wp_frames[w_i] - 7 + n) % n
        fc = frames[ci]
        # 7 painted bars across the 12m roadway
        for bar in range(-3, 4):
            lat_c = bar * 1.48
            hw_bar = 0.34
            hl_bar = 1.45
            # Account for slight road camber so stripes sit cleanly above asphalt
            z_off = 0.038 + 0.012 * (1.0 - min(1.0, abs(lat_c) / half_w))
            pts = [
                fc["pos"] - fc["tang"] * hl_bar + fc["right"] * (lat_c - hw_bar) + Vector((0, 0, z_off)),
                fc["pos"] - fc["tang"] * hl_bar + fc["right"] * (lat_c + hw_bar) + Vector((0, 0, z_off)),
                fc["pos"] + fc["tang"] * hl_bar + fc["right"] * (lat_c + hw_bar) + Vector((0, 0, z_off)),
                fc["pos"] + fc["tang"] * hl_bar + fc["right"] * (lat_c - hw_bar) + Vector((0, 0, z_off)),
            ]
            face = bm_cw.faces.new([bm_cw.verts.new(p) for p in pts])
            face.loops[0][uv_cw].uv = (0, 0)
            face.loops[1][uv_cw].uv = (1, 0)
            face.loops[2][uv_cw].uv = (1, 1)
            face.loops[3][uv_cw].uv = (0, 1)
    create_mesh_obj("Track_Crosswalks", bm_cw, col_track, mat_line)

    # Subtle dark braking rubber/skid streaks entering T1, T3, T5, T6, T7, T8, T9
    bm_skid = bmesh.new()
    uv_skid = bm_skid.loops.layers.uv.new("UVMap")
    heavy_braking_wps = [1, 3, 5, 6, 8, 9, 10]  # T1, T3, T5, T6, T7, T8, T9
    for w_i in heavy_braking_wps:
        apex_i = wp_frames[w_i]
        # Determine outer side of corner for realistic racing-line braking entry
        c_sum = sum(frames[(apex_i + k) % n]["curv"] for k in range(-3, 4))
        outer_sign = 1.0 if c_sum >= 0 else -1.0
        # Twin tire-track rubber ribbons over ~13 spline steps (~58m) approaching braking point
        steps_len = 13
        for tire_pair in (-0.82, 0.82):
            for step in range(steps_len):
                i0 = (apex_i - steps_len - 2 + step + n) % n
                i1 = (i0 + 1) % n
                frac0 = step / steps_len
                frac1 = (step + 1) / steps_len
                # Gently drift from outer entry toward turn-in
                lat0 = outer_sign * (2.65 - 0.9 * frac0 * frac0) + tire_pair
                lat1 = outer_sign * (2.65 - 0.9 * frac1 * frac1) + tire_pair
                # Taper width at start/end of braking zone
                w0 = 0.24 * math.sin(max(0.08, frac0) * math.pi)
                w1 = 0.24 * math.sin(max(0.08, frac1) * math.pi)
                w0 = max(0.07, w0)
                w1 = max(0.07, w1)
                f0, f1 = frames[i0], frames[i1]
                z0 = 0.036 + 0.008 * (1.0 - min(1.0, abs(lat0) / half_w))
                z1 = 0.036 + 0.008 * (1.0 - min(1.0, abs(lat1) / half_w))
                pts = [
                    f0["pos"] + f0["right"] * (lat0 - w0) + Vector((0, 0, z0)),
                    f0["pos"] + f0["right"] * (lat0 + w0) + Vector((0, 0, z0)),
                    f1["pos"] + f1["right"] * (lat1 + w1) + Vector((0, 0, z1)),
                    f1["pos"] + f1["right"] * (lat1 - w1) + Vector((0, 0, z1)),
                ]
                face = bm_skid.faces.new([bm_skid.verts.new(p) for p in pts])
                face.loops[0][uv_skid].uv = (0, frac0)
                face.loops[1][uv_skid].uv = (1, frac0)
                face.loops[2][uv_skid].uv = (1, frac1)
                face.loops[3][uv_skid].uv = (0, frac1)
    create_mesh_obj("Track_BrakingSkids", bm_skid, col_track, mat_skid)

    # Detailed concrete Jersey barriers + corrugated Armco steel rails
    for side_name, sign in (("L", -1.0), ("R", 1.0)):
        lat_toe = sign * barrier_offset
        lat_knee = sign * (barrier_offset + 0.09)
        lat_top_in = sign * (barrier_offset + 0.16)
        lat_top_out = sign * (barrier_offset + 0.34)
        lat_back = sign * (barrier_offset + 0.44)
        # Sloped New Jersey concrete barrier profile (clean UVs for precast seams)
        jersey_prof = [
            (lat_toe, curb_h),
            (lat_knee, curb_h + 0.24),
            (lat_top_in, curb_h + 0.72),
            (lat_top_out, curb_h + 0.72),
            (lat_back, curb_h),
        ]
        if sign < 0:
            jersey_prof.reverse()
        build_ribbon(
            f"Track_BarrierBase_{side_name}",
            jersey_prof,
            mat_barrier_conc, uv_scale_v=0.22, uv_scale_u=0.6, smooth=False,
        )

        # Armco steel W-beam rail mounted above concrete Jersey barrier
        rail_in = sign * (barrier_offset + 0.08)
        rail_mid = sign * (barrier_offset + 0.14)
        rail_prof = [
            (rail_in, curb_h + 0.76),
            (rail_mid, curb_h + 0.86),
            (rail_in, curb_h + 0.96),
            # Capping strip: catches the light, and the snow in winter.
            (sign * (barrier_offset + 0.19), curb_h + 0.965),
        ]
        if sign < 0:
            rail_prof.reverse()
        build_ribbon(
            f"Track_BarrierRail_{side_name}",
            rail_prof,
            mat_barrier_rail, uv_scale_v=0.30, uv_scale_u=1.0, smooth=False,
        )

    # Upgraded Motorsport FIA Catch-Fence (tight posts + 5 tension cables + intermediate vertical mesh ribs!)
    bm_fence = bmesh.new()
    lat_net = lambda sg: sg * (barrier_offset + 0.25)  # noqa: E731
    fence_mask = {1.0: [False] * n, -1.0: [False] * n}
    for w_i in heavy_braking_wps:
        apex_i = wp_frames[w_i]
        c_sum = sum(frames[(apex_i + k) % n]["curv"] for k in range(-3, 4))
        outer_sign = 1.0 if c_sum >= 0 else -1.0
        for off in range(-10, 7):
            fence_mask[outer_sign][(apex_i + off + n) % n] = True
    # Spectator catch-fence along Kauppatori start straight right side (concept_01)
    for off in range(-8, 20):
        fence_mask[1.0][(off + n) % n] = True

    for sign in (-1.0, 1.0):
        mask = fence_mask[sign]
        lat_f = sign * (barrier_offset + 0.25)
        for i in range(n):
            if not mask[i]:
                continue
            f0 = frames[i]
            ang_f = math.atan2(f0["tang"].y, f0["tang"].x)
            # Sturdy upright steel FIA post every frame (~4.4m) + angled debris-catch cantilever arm
            p_post = f0["pos"] + f0["right"] * lat_f + Vector((0, 0, curb_h + 1.85))
            add_box_bm(bm_fence, 0, p_post, (0.085, 0.085, 2.25), ang_f)
            p_arm = f0["pos"] + f0["right"] * (lat_f - sign * 0.18) + Vector((0, 0, curb_h + 3.00))
            add_box_bm(bm_fence, 0, p_arm, (0.065, 0.46, 0.065), ang_f)
            # Horizontal FIA tension cables + fine intermediate vertical wire-mesh mullions between consecutive frames
            i_next = (i + 1) % n
            if mask[i_next]:
                f1 = frames[i_next]
                for rz in (curb_h + 1.20, curb_h + 1.56, curb_h + 1.92, curb_h + 2.28, curb_h + 2.64, curb_h + 2.96):
                    p0 = f0["pos"] + f0["right"] * lat_f + Vector((0, 0, rz))
                    p1 = f1["pos"] + f1["right"] * lat_f + Vector((0, 0, rz))
                    mid = (p0 + p1) * 0.5
                    seg_len = (p1 - p0).length
                    seg_ang = math.atan2(p1.y - p0.y, p1.x - p0.x)
                    add_box_bm(bm_fence, 0, mid, (seg_len + 0.04, 0.032, 0.032), seg_ang)
                # Crisp centered vertical mesh divider per bay for authentic FIA chain-link silhouette
                pm = (f0["pos"] + f0["right"] * lat_f).lerp(f1["pos"] + f1["right"] * lat_f, 0.50) + Vector((0, 0, curb_h + 2.04))
                add_box_bm(bm_fence, 0, pm, (0.032, 0.032, 1.80), ang_f)
    create_mesh_obj("Track_CatchFence", bm_fence, col_track, mat_catch_fence)

    # Chain-link netting between the posts and printed banners along the barrier (UVs in metres / panels).
    mat_net = make_mat("Mat_FenceMesh", (0.5, 0.5, 0.5), roughness=0.5, metallic=0.6)
    mat_banner = make_mat("Mat_BarrierBanner", (0.8, 0.8, 0.8), roughness=0.6)
    bm_net, bm_ban = bmesh.new(), bmesh.new()
    uv_net, uv_ban = bm_net.loops.layers.uv.new("UVMap"), bm_ban.loops.layers.uv.new("UVMap")

    def strip(bm, uv, pts, uvs):
        fc = bm.faces.new([bm.verts.new(p) for p in pts])
        for lp, q in zip(fc.loops, uvs):
            lp[uv].uv = q

    for sign in (-1.0, 1.0):
        for i in range(n):
            j = (i + 1) % n
            f0, f1 = frames[i], frames[j]
            up = Vector((0, 0, 1))
            if fence_mask[sign][i] and fence_mask[sign][j]:
                a0, a1 = f0["pos"] + f0["right"] * lat_net(sign), f1["pos"] + f1["right"] * lat_net(sign)
                w = (a1 - a0).length
                strip(bm_net, uv_net, [a0 + up * (curb_h + 0.95), a1 + up * (curb_h + 0.95), a1 + up * (curb_h + 2.96), a0 + up * (curb_h + 2.96)], [(0, 0), (w, 0), (w, 2.01), (0, 2.01)])
            dressed = fence_mask[sign][i] or (i // 9) % 5 == 2
            if dressed and i % 3 != 2:
                lo, hi = barrier_offset + 0.105, barrier_offset + 0.150
                p = [f["pos"] + f["right"] * sign * la + up * (curb_h + z) for f, la, z in ((f0, lo, 0.255), (f1, lo, 0.255), (f1, hi, 0.690), (f0, hi, 0.690))]
                inset = (p[1] - p[0]) * 0.02
                p = [p[0] + inset, p[1] - inset, p[2] - inset, p[3] + inset]
                p = [q - f0["right"] * sign * 0.022 for q in p]
                row = ((i // 3) * 5 + (3 if sign > 0 else 0)) % 8
                v0, v1 = 1 - (row + 1) / 8, 1 - row / 8
                quad = [(0, v0), (1, v0), (1, v1), (0, v1)]
                if sign > 0:  # read from the track side
                    p = [p[1], p[0], p[3], p[2]]
                strip(bm_ban, uv_ban, p, quad)
    create_mesh_obj("Track_FenceMesh", bm_net, col_track, mat_net)
    create_mesh_obj("Track_BarrierBanners", bm_ban, col_track, mat_banner)

    # Corner FIA apex kerbs + Start/Finish Straight red-and-white kerbs (concept_01!)
    bm_kerb = bmesh.new()
    uv_kerb = bm_kerb.loops.layers.uv.new("UVMap")
    start_kerb_frames = {(off + n) % n for off in range(-8, 15)}
    kerbed = {}
    for i in range(n):
        c = frames[i]["curv"]
        sides = {-1.0 if c > 0 else 1.0} if abs(c) >= 0.024 else set()
        if i in start_kerb_frames:
            sides |= {-1.0, 1.0}
        kerbed[i] = sides
    # Cross-section from the road outwards: (offset from the road edge, height).
    profile = [(-0.62, 0.004), (-0.56, 0.026), (-0.30, 0.058), (-0.06, 0.092), (0.04, 0.095)]
    blocks = 3
    for i in range(n):
        for sign in kerbed[i]:
            f0, f1 = frames[i], frames[(i + 1) % n]
            starts, ends = sign not in kerbed[(i - 1) % n], sign not in kerbed[(i + 1) % n]
            for b in range(blocks):
                t0, t1 = b / blocks, (b + 1) / blocks
                rise0 = 0.0 if starts and b == 0 else 1.0
                rise1 = 0.0 if ends and b == blocks - 1 else 1.0
                for (l0, z0), (l1, z1) in zip(profile[:-1], profile[1:]):
                    def at(t, la, z, rise):
                        p = f0["pos"].lerp(f1["pos"], t) + f0["right"].lerp(f1["right"], t) * sign * (half_w + la)
                        return p + Vector((0, 0, 0.004 + (z - 0.004) * rise))

                    pts = [at(t0, l0, z0, rise0), at(t0, l1, z1, rise0), at(t1, l1, z1, rise1), at(t1, l0, z0, rise1)]
                    # u = metres across (0 at the road side), v = metres along
                    seg = (f1["pos"] - f0["pos"]).length
                    uv = [(l0 + 0.62, t0 * seg), (l1 + 0.62, t0 * seg), (l1 + 0.62, t1 * seg), (l0 + 0.62, t1 * seg)]
                    if sign < 0:
                        pts, uv = [pts[1], pts[0], pts[3], pts[2]], [uv[1], uv[0], uv[3], uv[2]]
                    face = bm_kerb.faces.new([bm_kerb.verts.new(p) for p in pts])
                    face.material_index = (i * blocks + b) % 2
                    for lp, q in zip(face.loops, uv):
                        lp[uv_kerb].uv = q
    create_mesh_obj("Track_ApexKerbs", bm_kerb, col_track, [mat_kerb_red, mat_kerb_white])

    # Outer corner chevron warning boards + 100m / 50m braking boards
    bm_chev = bmesh.new()
    uv_chev = bm_chev.loops.layers.uv.new("UVMap")
    bm_brk = bmesh.new()
    uv_brk = bm_brk.loops.layers.uv.new("UVMap")
    last_chev_i = -20
    braked_corners = []

    for i in range(n):
        c = frames[i]["curv"]
        if abs(c) > 0.042 and (i - last_chev_i) > 6:
            last_chev_i = i
            outer_sign = 1.0 if c > 0 else -1.0
            f = frames[i]
            pos = f["pos"] + f["right"] * (outer_sign * (barrier_offset + 0.28)) + Vector((0, 0, 1.38))
            fw = -f["tang"]  # faces oncoming driver
            rt = f["right"]  # driver's RIGHT (+X on driver screen)
            # Front chevron face (normal = rt x Z = -tang = fw)
            p0 = pos - rt * 0.85 - Vector((0, 0, 0.52))
            p1 = pos + rt * 0.85 - Vector((0, 0, 0.52))
            p2 = pos + rt * 0.85 + Vector((0, 0, 0.52))
            p3 = pos - rt * 0.85 + Vector((0, 0, 0.52))
            fc = bm_chev.faces.new([bm_chev.verts.new(p) for p in (p0, p1, p2, p3)])
            fc.material_index = 0
            fc.loops[0][uv_chev].uv = (0, 0)
            fc.loops[1][uv_chev].uv = (1, 0)
            fc.loops[2][uv_chev].uv = (1, 1)
            fc.loops[3][uv_chev].uv = (0, 1)
            # Dark steel backing plate + post
            back_c = pos - fw * 0.04
            ang_c = math.atan2(f["tang"].y, f["tang"].x)
            add_box_bm(bm_chev, 1, back_c, (0.05, 1.72, 1.06), ang_c)
            add_box_bm(bm_chev, 1, (back_c.x, back_c.y, back_c.z - 0.72), (0.07, 0.07, 0.90), ang_c)

            if not braked_corners or (i - braked_corners[-1][0]) > 24:
                braked_corners.append((i, outer_sign))

    # Place 100m (~22 steps back) & 50m (~11 steps back) braking distance boards
    # UV verification:
    #   Driver travels along +tang, looks into board facing fw = -tang.
    #   Driver's LEFT  = -f["right"], Driver's RIGHT = +f["right"], UP = +Z.
    #   p0 (bottom-left)  -> UV (0, 0) -> glTF (0, 1)
    #   p1 (bottom-right) -> UV (1, 0) -> glTF (1, 1)
    #   p2 (top-right)    -> UV (1, 1) -> glTF (1, 0)
    #   p3 (top-left)     -> UV (0, 1) -> glTF (0, 0)
    #   With CanvasTexture.flipY = false, (0,0) is top-left & (1,1) is bottom-right,
    #   so "100" / "50" reads strictly LEFT-TO-RIGHT and RIGHT-SIDE-UP!
    for corner_idx, outer_sign in braked_corners:
        for step_back, mat_i in ((22, 0), (11, 1)):
            bi = (corner_idx - step_back + n) % n
            f = frames[bi]
            # Raise board bottom to z_rel = 1.40m so 100/50 boards completely clear Jersey barrier + Armco rail
            pos = f["pos"] + f["right"] * (outer_sign * 7.35) + Vector((0, 0, 1.84))
            fw = -f["tang"]
            rt = f["right"]  # verified == Vector((-fw.y, fw.x, 0.0))
            ang_b = math.atan2(f["tang"].y, f["tang"].x)

            # Front graphic face slightly forward of backing box
            front_c = pos + fw * 0.036
            pts = [
                front_c - rt * 0.58 - Vector((0, 0, 0.44)),
                front_c + rt * 0.58 - Vector((0, 0, 0.44)),
                front_c + rt * 0.58 + Vector((0, 0, 0.44)),
                front_c - rt * 0.58 + Vector((0, 0, 0.44)),
            ]
            face = bm_brk.faces.new([bm_brk.verts.new(p) for p in pts])
            face.material_index = mat_i
            face.loops[0][uv_brk].uv = (0.0, 0.0)
            face.loops[1][uv_brk].uv = (1.0, 0.0)
            face.loops[2][uv_brk].uv = (1.0, 1.0)
            face.loops[3][uv_brk].uv = (0.0, 1.0)

            # Slim metallic board chassis + taller twin mounting posts down to sidewalk
            add_box_bm(bm_brk, 2, pos, (0.06, 1.22, 0.94), ang_b)
            for py_off in (-0.38, 0.38):
                p_post = pos + rt * py_off - Vector((0, 0, 1.04))
                add_box_bm(bm_brk, 2, p_post, (0.065, 0.065, 1.42), ang_b)

    create_mesh_obj("Track_Chevrons", bm_chev, col_track, [mat_sign_chev, mat_gantry])
    create_mesh_obj("Track_BrakingBoards", bm_brk, col_track, [mat_brake_100, mat_brake_50, mat_gantry])

    # Start / Finish checkered strip
    f0 = frames[0]
    bm_sf = bmesh.new()
    for r in range(2):
        for c in range(12):
            u0 = -half_w + 0.5 + (c / 12) * (2 * half_w - 1.0)
            u1 = -half_w + 0.5 + ((c + 1) / 12) * (2 * half_w - 1.0)
            v0, v1 = -1.2 + r * 1.2, r * 1.2
            pts = [
                f0["pos"] + f0["tang"] * v0 + f0["right"] * u0 + Vector((0, 0, 0.042)),
                f0["pos"] + f0["tang"] * v0 + f0["right"] * u1 + Vector((0, 0, 0.042)),
                f0["pos"] + f0["tang"] * v1 + f0["right"] * u1 + Vector((0, 0, 0.042)),
                f0["pos"] + f0["tang"] * v1 + f0["right"] * u0 + Vector((0, 0, 0.042)),
            ]
            face = bm_sf.faces.new([bm_sf.verts.new(p) for p in pts])
            face.material_index = (r + c) % 2
    create_mesh_obj("Track_StartFinishLine", bm_sf, col_track, [mat_checker, mat_checker_blk])

    # Upgraded Start/Finish Gantry (proportional 4.8:1 OULU STREET GP fascia banner — zero text squash! — + 5-pod lights)
    bm_gan = bmesh.new()
    uv_gan = bm_gan.loops.layers.uv.new("UVMap")
    ang_g = math.atan2(f0["tang"].y, f0["tang"].x)
    base_g = Matrix.Translation(f0["pos"]) @ Matrix.Rotation(ang_g, 4, "Z")

    def add_gbox(mat_idx, cx, cy, cz, sx, sy, sz):
        res = bmesh.ops.create_cube(bm_gan, size=1.0)
        m = base_g @ Matrix.Translation((cx, cy, cz)) @ Matrix.Diagonal((sx, sy, sz, 1.0))
        bmesh.ops.transform(bm_gan, matrix=m, verts=res["verts"])
        for v in res["verts"]:
            for f in v.link_faces:
                f.material_index = mat_idx

    # Material indices: 0=gantry, 1=fascia, 2=accent, 3=red_glow, 4=green_glow, 5=concrete
    # Concrete footings + taller twin steel truss portal towers on left (+Y) & right (-Y)
    for ty in (-7.35, 7.35):
        add_gbox(5, 0.0, ty, 0.45, 1.15, 1.05, 0.90)
        for dx in (-0.34, 0.34):
            for dy in (-0.28, 0.28):
                add_gbox(0, dx, ty + dy, 4.05, 0.14, 0.14, 6.50)
        for tz in (1.5, 2.7, 3.9, 5.1, 6.3, 7.2):
            add_gbox(0, 0.0, ty, tz, 0.80, 0.68, 0.10)

    # Overhead steel box-truss bridge chords (5.20m .. 7.28m) + vertical struts
    add_gbox(0, -0.34, 0.0, 7.28, 0.16, 15.6, 0.16)
    add_gbox(0,  0.34, 0.0, 7.28, 0.16, 15.6, 0.16)
    add_gbox(0, -0.34, 0.0, 5.20, 0.16, 15.6, 0.16)
    add_gbox(0,  0.34, 0.0, 5.20, 0.16, 15.6, 0.16)
    for sy_pos in (-6.4, -4.6, 4.6, 6.4):
        add_gbox(0, 0.0, sy_pos, 6.24, 0.72, 0.11, 2.08)

    # Tall dark overhead fascia housing + crisp orange-red racing trim strips (matches concept_01 proportions!)
    add_gbox(0, 0.0, 0.0, 6.24, 0.64, 14.0, 1.92)
    add_gbox(2, -0.36, 0.0, 7.21, 0.08, 14.0, 0.09)
    add_gbox(2,  0.36, 0.0, 7.21, 0.08, 14.0, 0.09)
    add_gbox(2, -0.36, 0.0, 5.27, 0.08, 14.0, 0.09)
    add_gbox(2,  0.36, 0.0, 5.27, 0.08, 14.0, 0.09)

    # UV-mapped front & rear "OULU STREET GP" fascia banners (8.8m x 1.82m = 4.8:1 matching 1024x256 texture!)
    front_pts = [
        base_g @ Vector((-0.36,  4.4, 5.33)),  # driver bottom-left
        base_g @ Vector((-0.36, -4.4, 5.33)),  # driver bottom-right
        base_g @ Vector((-0.36, -4.4, 7.15)),  # driver top-right
        base_g @ Vector((-0.36,  4.4, 7.15)),  # driver top-left
    ]
    ff = bm_gan.faces.new([bm_gan.verts.new(p) for p in front_pts])
    ff.material_index = 1
    ff.loops[0][uv_gan].uv = (0.0, 0.0)
    ff.loops[1][uv_gan].uv = (1.0, 0.0)
    ff.loops[2][uv_gan].uv = (1.0, 1.0)
    ff.loops[3][uv_gan].uv = (0.0, 1.0)

    back_pts = [
        base_g @ Vector((0.36, -4.4, 5.33)),
        base_g @ Vector((0.36,  4.4, 5.33)),
        base_g @ Vector((0.36,  4.4, 7.15)),
        base_g @ Vector((0.36, -4.4, 7.15)),
    ]
    fb = bm_gan.faces.new([bm_gan.verts.new(p) for p in back_pts])
    fb.material_index = 1
    fb.loops[0][uv_gan].uv = (0.0, 0.0)
    fb.loops[1][uv_gan].uv = (1.0, 0.0)
    fb.loops[2][uv_gan].uv = (1.0, 1.0)
    fb.loops[3][uv_gan].uv = (0.0, 1.0)

    # 5-pod FIA start light array hanging cleanly underneath center span (red upper + green lower lenses)
    add_gbox(0, -0.32, 0.0, 5.04, 0.16, 4.6, 0.12)
    for ly in (-1.8, -0.9, 0.0, 0.9, 1.8):
        add_gbox(0, -0.32, ly, 4.58, 0.24, 0.48, 0.86)
        add_gbox(0, -0.44, ly, 4.80, 0.12, 0.44, 0.08)
        add_gbox(3, -0.46, ly, 4.72, 0.05, 0.26, 0.22)
        add_gbox(4, -0.46, ly, 4.40, 0.05, 0.26, 0.22)

    create_mesh_obj(
        "Track_StartGantry", bm_gan, col_track,
        [mat_gantry, mat_gantry_fascia, mat_barrier_accent, mat_gantry_glow, mat_gantry_green, mat_barrier_conc],
    )

    # Sleek Open-Truss Spectator Grandstand at Kauppatori Start Straight
    # (Cathedral / Franzen Park sightlines kept 100% unobstructed!)
    bm_gs = bmesh.new()
    gs_spots = [
        (12, 1.0, 11.6, 26.0),   # Kauppatori East Grandstand (open steel truss back)
    ]
    gs_clear_zones = []
    # Material indices: 0=gantry_steel, 1=seats_blue, 2=accent_orange, 3=concrete, 4=crowd_accent, 5=rail
    for frame_idx, side, lat_start, gs_len in gs_spots:
        f = frames[frame_idx]
        gs_pos = f["pos"] + f["right"] * (side * lat_start)
        gs_ang = math.atan2(f["tang"].y, f["tang"].x)
        gs_clear_zones.append((gs_pos.x, gs_pos.y, gs_len * 0.62))

        # Concrete foundation plinth & front safety railing
        base_c = gs_pos + f["right"] * (side * 2.4) + Vector((0, 0, 0.30))
        add_box_bm(bm_gs, 3, base_c, (gs_len + 0.6, 5.2, 0.60), gs_ang)
        front_rail = gs_pos + f["right"] * (side * -0.15) + Vector((0, 0, 1.15))
        add_box_bm(bm_gs, 5, front_rail, (gs_len, 0.09, 0.12), gs_ang)

        # 5 stepped seating tiers (the spectators are placed by street_life.py)
        for tier in range(5):
            lat_off = 0.30 + tier * 0.85
            tz = 0.78 + tier * 0.54
            c_world = gs_pos + f["right"] * (side * lat_off) + Vector((0, 0, tz))
            add_box_bm(bm_gs, 3, c_world - Vector((0, 0, 0.20)), (gs_len, 0.88, 0.30), gs_ang)
            add_box_bm(bm_gs, 1 if tier % 2 == 0 else 2, c_world + Vector((0, 0, 0.04)), (gs_len - 0.5, 0.52, 0.20), gs_ang)

        # Open steel truss framing (NO solid brown rear box!) + cantilevered roof rafters
        n_cols = 7
        for k in range(n_cols):
            u = -gs_len * 0.48 + (k / (n_cols - 1)) * (gs_len * 0.96)
            col_p = gs_pos + f["tang"] * u + f["right"] * (side * 4.65) + Vector((0, 0, 3.25))
            add_box_bm(bm_gs, 0, col_p, (0.18, 0.18, 5.9), gs_ang)
            # Slender overhead cantilevered roof truss rafter
            rafter_p = gs_pos + f["tang"] * u + f["right"] * (side * 2.15) + Vector((0, 0, 6.08))
            add_box_bm(bm_gs, 0, rafter_p, (0.14, 5.6, 0.20), gs_ang)
            # Open X-brace diagonal strut between adjacent columns
            if k + 1 < n_cols:
                u_next = -gs_len * 0.48 + ((k + 1) / (n_cols - 1)) * (gs_len * 0.96)
                p_bl = gs_pos + f["tang"] * u + f["right"] * (side * 4.65) + Vector((0, 0, 1.0))
                p_tr = gs_pos + f["tang"] * u_next + f["right"] * (side * 4.65) + Vector((0, 0, 5.4))
                p_tl = gs_pos + f["tang"] * u + f["right"] * (side * 4.65) + Vector((0, 0, 5.4))
                p_br = gs_pos + f["tang"] * u_next + f["right"] * (side * 4.65) + Vector((0, 0, 1.0))
                add_tube_segment_bm(bm_gs, 0, p_bl, p_tr, 0.045, 0.045, segs=4)
                add_tube_segment_bm(bm_gs, 0, p_tl, p_br, 0.045, 0.045, segs=4)

        # Open horizontal steel safety rails at rear (instead of solid wall)
        for rz in (3.6, 4.3, 5.85):
            rail_back = gs_pos + f["right"] * (side * 4.65) + Vector((0, 0, rz))
            add_box_bm(bm_gs, 5, rail_back, (gs_len + 0.2, 0.09, 0.09), gs_ang)

        roof_c = gs_pos + f["right"] * (side * 2.15) + Vector((0, 0, 6.28))
        add_box_bm(bm_gs, 0, roof_c, (gs_len + 0.8, 5.8, 0.16), gs_ang)
        fascia_c = gs_pos + f["right"] * (side * -0.70) + Vector((0, 0, 6.20))
        add_box_bm(bm_gs, 2, fascia_c, (gs_len + 0.8, 0.12, 0.34), gs_ang)

    create_mesh_obj(
        "Track_Grandstands", bm_gs, col_track,
        [mat_gantry, mat_stand_seat, mat_barrier_accent, mat_barrier_conc, mat_crowd_accent, mat_barrier_rail],
    )
    return gs_clear_zones


# ---------------------------------------------------------------------------
# 2. Real OSM City Blocks, Plazas, Park Paths, Seawall & Pier (oulu_city.glb)
# ---------------------------------------------------------------------------
HERO_OSM_REGEX = (
    "tuomiokirkko", "kauppahalli", "teatteri", "kirjasto",
    "kaupungintalo", "aitta", "tervasoihtu", "loimu",
    "tähtitorni", "linnan kellari", "lyseo",
)


def signed_area_2d(pts):
    a = 0.0
    for i in range(len(pts)):
        x0, y0 = pts[i]
        x1, y1 = pts[(i + 1) % len(pts)]
        a += x0 * y1 - x1 * y0
    return 0.5 * a


def clean_ring(raw_pts):
    pts = []
    for p in raw_pts:
        if not pts or math.hypot(p[0] - pts[-1][0], p[1] - pts[-1][1]) > 0.2:
            pts.append([float(p[0]), float(p[1])])
    if len(pts) > 1 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) < 0.25:
        pts.pop()
    if len(pts) < 3:
        return None
    if signed_area_2d(pts) < 0:
        pts.reverse()
    return pts


def polygon_clear_of_track(pts, frames):
    # Check vertices, midpoints, and quarter-points for guaranteed zero road/barrier clipping
    for i in range(len(pts)):
        p0 = pts[i]
        p1 = pts[(i + 1) % len(pts)]
        if min_dist_to_track(p0[0], p0[1], frames) < 8.8:
            return False
        for frac in (0.25, 0.5, 0.75):
            mx = p0[0] + (p1[0] - p0[0]) * frac
            my = p0[1] + (p1[1] - p0[1]) * frac
            if min_dist_to_track(mx, my, frames) < 8.8:
                return False
    return True


def point_in_poly_2d(x, y, poly):
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / (yj - yi + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def compute_obb_2d(ring):
    """Compute an oriented bounding box aligned with the polygon's longest edge."""
    best_len = -1.0
    ux, uy = 1.0, 0.0
    for i in range(len(ring)):
        x0, y0 = ring[i]
        x1, y1 = ring[(i + 1) % len(ring)]
        dx, dy = x1 - x0, y1 - y0
        l = math.hypot(dx, dy)
        if l > best_len:
            best_len = l
            ux, uy = dx / l, dy / l
    vx, vy = -uy, ux

    s_vals = [p[0] * ux + p[1] * uy for p in ring]
    t_vals = [p[0] * vx + p[1] * vy for p in ring]
    s_min, s_max = min(s_vals), max(s_vals)
    t_min, t_max = min(t_vals), max(t_vals)
    ls = s_max - s_min
    lt = t_max - t_min
    sc = 0.5 * (s_min + s_max)
    tc = 0.5 * (t_min + t_max)
    cx = sc * ux + tc * vx
    cy = sc * uy + tc * vy

    # Ensure primary axis is the longer side
    if lt > ls:
        ls, lt = lt, ls
        ux, uy = vx, vy
    ang = math.atan2(uy, ux)
    return cx, cy, ls, lt, ang


def add_uv_plane_patch(bm, mat_idx, center, size_xy, rot_z, uv_scale=4.0):
    """Add a clean UV-mapped flat rectangular ground/plaza/path patch."""
    hx, hy = size_xy[0] * 0.5, size_xy[1] * 0.5
    m = Matrix.Translation(center) @ Matrix.Rotation(rot_z, 4, "Z")
    pts = [
        m @ Vector((-hx, -hy, 0.0)),
        m @ Vector((hx, -hy, 0.0)),
        m @ Vector((hx, hy, 0.0)),
        m @ Vector((-hx, hy, 0.0)),
    ]
    uv = ensure_uv(bm)
    face = bm.faces.new([bm.verts.new(p) for p in pts])
    face.material_index = mat_idx
    face.loops[0][uv].uv = (0.0, 0.0)
    face.loops[1][uv].uv = (size_xy[0] / uv_scale, 0.0)
    face.loops[2][uv].uv = (size_xy[0] / uv_scale, size_xy[1] / uv_scale)
    face.loops[3][uv].uv = (0.0, size_xy[1] / uv_scale)
    return face


def add_terrain_conforming_patch(bm, mat_idx, center_xy, size_xy, rot_z, frames, dz=-0.04, sub_u=5, sub_v=4, uv_scale=8.0, clip_track_dist=7.2):
    """Add a subdivided UV-mapped ground/lawn/plaza patch that conforms smoothly to nearest road elevation."""
    hx, hy = size_xy[0] * 0.5, size_xy[1] * 0.5
    ca, sa = math.cos(rot_z), math.sin(rot_z)
    uv = ensure_uv(bm)
    grid = []
    for iv in range(sub_v + 1):
        lv = -hy + (iv / sub_v) * size_xy[1]
        row = []
        for iu in range(sub_u + 1):
            lu = -hx + (iu / sub_u) * size_xy[0]
            wx = center_xy[0] + lu * ca - lv * sa
            wy = center_xy[1] + lu * sa + lv * ca
            idx_f, d_track = nearest_frame(wx, wy, frames)
            wz = frames[idx_f]["pos"].z + dz
            # Gently dip edge if vertex comes near the asphalt edge so grass never pokes over curbs
            if d_track < clip_track_dist:
                wz = frames[idx_f]["pos"].z - 0.16
            row.append((bm.verts.new((wx, wy, wz)), lu, lv))
        grid.append(row)
    for iv in range(sub_v):
        for iu in range(sub_u):
            a, b, c, d = grid[iv][iu], grid[iv][iu + 1], grid[iv + 1][iu + 1], grid[iv + 1][iu]
            f = bm.faces.new((a[0], b[0], c[0], d[0]))
            f.material_index = mat_idx
            for lp, node in zip(f.loops, (a, b, c, d)):
                lp[uv].uv = (node[1] / uv_scale, node[2] / uv_scale)


def add_organic_island_bm(bm, top_mat_idx, bank_mat_idx, center_xy, rx, ry, rot_z, top_z, crown_dz=0.6, bank_w=6.5, base_z=-1.8, segs=18, seed=1, uv_scale=12.0):
    """Build an organic multi-vertex coastal island with gently crowned grassy top & sloped granite/riprap shore bank."""
    rng = random.Random(seed)
    ca, sa = math.cos(rot_z), math.sin(rot_z)
    p1 = rng.uniform(0, math.tau)
    p2 = rng.uniform(0, math.tau)
    p3 = rng.uniform(0, math.tau)

    top_ring = []
    bot_ring = []
    for k in range(segs):
        ang = (k / segs) * math.tau
        # Smooth organic coastline modulation (multi-harmonic headland/cove lobes)
        mod = (
            1.0
            + 0.13 * math.sin(2.0 * ang + p1)
            + 0.08 * math.cos(3.0 * ang + p2)
            + 0.05 * math.sin(5.0 * ang + p3)
        )
        lx = math.cos(ang) * rx * mod
        ly = math.sin(ang) * ry * mod
        wx = center_xy[0] + lx * ca - ly * sa
        wy = center_xy[1] + lx * sa + ly * ca

        # Outward normal for sloped granite shoreline bank
        r_len = max(1e-3, math.hypot(lx, ly))
        ox = (lx / r_len) * bank_w
        oy = (ly / r_len) * bank_w
        bx = center_xy[0] + (lx + ox) * ca - (ly + oy) * sa
        by = center_xy[1] + (lx + ox) * sa + (ly + oy) * ca

        top_ring.append(bm.verts.new((wx, wy, top_z)))
        bot_ring.append(bm.verts.new((bx, by, base_z)))

    center_v = bm.verts.new((center_xy[0], center_xy[1], top_z + crown_dz))
    uv = ensure_uv(bm)

    # Top grassy/island fan
    for k in range(segs):
        kn = (k + 1) % segs
        f_top = bm.faces.new((center_v, top_ring[k], top_ring[kn]))
        f_top.material_index = top_mat_idx
        for lp in f_top.loops:
            lp[uv].uv = (lp.vert.co.x / uv_scale, lp.vert.co.y / uv_scale)

        # Sloped granite / riprap shoreline bank descending cleanly into water
        f_bank = bm.faces.new((top_ring[kn], top_ring[k], bot_ring[k], bot_ring[kn]))
        f_bank.material_index = bank_mat_idx
        seg_u0 = k * 2.0
        seg_u1 = (k + 1) * 2.0
        f_bank.loops[0][uv].uv = (seg_u1, 1.0)
        f_bank.loops[1][uv].uv = (seg_u0, 1.0)
        f_bank.loops[2][uv].uv = (seg_u0, 0.0)
        f_bank.loops[3][uv].uv = (seg_u1, 0.0)


def quay_distance(x, y):
    """Signed distance inland (+land, -water) from the Torinranta quay reference line."""
    return (x - (-340.0)) * 0.845 + (y - 0.0) * (-0.534)


def is_on_mainland_land(x, y):
    """True only when (x, y) sits strictly on dry mainland well inland of the Torinranta seawall & south of Oulujoki."""
    if quay_distance(x, y) < 10.0:
        return False
    if y > 345.0:
        return False
    if x < -160.0 and y > 235.0:
        return False
    return True


def build_city(frames, col_city, gs_clear_zones):
    mat_ground = make_mat("Mat_CityGround", (0.20, 0.21, 0.23), roughness=0.92)
    mat_park = make_mat("Mat_ParkGrass", (0.18, 0.30, 0.14), roughness=0.88)
    mat_seawall = make_mat("Mat_Seawall", (0.38, 0.36, 0.34), roughness=0.82)
    mat_island = make_mat("Mat_Pikisaari", (0.17, 0.25, 0.14), roughness=0.90)
    mat_cobble = make_mat("Mat_CobblePlaza", (0.44, 0.41, 0.38), roughness=0.78)
    mat_path = make_mat("Mat_Sidewalk", (0.40, 0.38, 0.36), roughness=0.84)
    mat_wood_deck = make_mat("Mat_WoodDeck", (0.34, 0.25, 0.17), roughness=0.82)

    # Material indices on City_TerrainAndParks:
    # 0=ground, 1=park, 2=seawall, 3=island, 4=cobble, 5=path_sidewalk, 6=wood_deck
    bm_env = bmesh.new()
    uv_env = bm_env.loops.layers.uv.new("UVMap")

    # Refined 88x72 mainland terrain grid (~12m cells!) extending wider inland to soften outer border (08a),
    # clamping vertices near the track strictly below the minimum nearby road Z (eliminates +23cm poke-through at T2!)
    # and dropping sharply seaward of the Torinranta seawall (eliminates underwater slab under pier in 01c!).
    gx_min, gx_max, nx = -435.0, 860.0, 88
    gy_min, gy_max, ny = -620.0, 395.0, 72
    grid_verts = []
    for iy in range(ny + 1):
        row = []
        y = gy_min + (gy_max - gy_min) * (iy / ny)
        for ix in range(nx + 1):
            x = gx_min + (gx_max - gx_min) * (ix / nx)
            qd = quay_distance(x, y)
            if qd < -1.5 or y > 348.0:
                # Drop strictly behind the straight Torinranta granite seawall & quay apron so ZERO sawtooth triangles poke across the shoreline (08b)!
                z = -2.35
            elif qd < 3.5 or y > 340.0:
                z = 1.05
            else:
                # Sample min Z of all track frames within 22m so terrain chords NEVER bridge above valley roads!
                near_zs = []
                best_d2 = 1e18
                best_z = 3.0
                for fr in frames:
                    dx = x - fr["pos"].x
                    dy = y - fr["pos"].y
                    d2 = dx * dx + dy * dy
                    if d2 < best_d2:
                        best_d2 = d2
                        best_z = fr["pos"].z
                    if d2 < 484.0:  # 22 m radius
                        near_zs.append(fr["pos"].z)
                base_z = min(near_zs) if near_zs else best_z
                z = base_z - 0.24
                # Gently taper far outer eastern/southern edges down toward sea/horizon so no sharp cliff edge in 08a
                edge_fade = max(0.0, (x - 620.0) / 240.0, (-480.0 - y) / 140.0)
                if edge_fade > 0.0:
                    z -= min(1.0, edge_fade) * 2.4
            row.append(bm_env.verts.new((x, y, z)))
        grid_verts.append(row)

    for iy in range(ny):
        for ix in range(nx):
            v0, v1, v2, v3 = (
                grid_verts[iy][ix],
                grid_verts[iy][ix + 1],
                grid_verts[iy + 1][ix + 1],
                grid_verts[iy + 1][ix],
            )
            f = bm_env.faces.new((v0, v1, v2, v3))
            f.material_index = 0
            for lp in f.loops:
                lp[uv_env].uv = (lp.vert.co.x / 12.0, lp.vert.co.y / 12.0)

    # Granite Masonry Seawall along Torinranta quay edge (aligned with real shoreline quay_d = -11.5)
    shore_ang = math.radians(-32.3)
    shore_dir = Vector((0.5345, 0.8452, 0.0))
    shore_sea = Vector((-0.8452, 0.5345, 0.0))
    shore_ref = Vector((-340.0, 0.0, 0.0)) + shore_sea * 11.5

    # Main masonry quay wall + continuous straight granite waterfront promenade apron (top z=1.52..1.58)
    # Runs razor-straight from south of Kauppahalli all the way north to Merikosken Sillat bridge abutment (eliminates 08b sawtooth shoreline!)
    sw_mid = shore_ref + shore_dir * 105.0
    add_box_bm(bm_env, 2, (sw_mid.x, sw_mid.y, -0.08), (5.5, 560.0, 3.00), shore_ang, uv_scale=4.0)
    add_box_bm(
        bm_env, 2,
        (sw_mid.x + shore_sea.x * 2.5, sw_mid.y + shore_sea.y * 2.5, 1.44),
        (1.15, 562.0, 0.22), shore_ang, uv_scale=3.0,
    )
    # Continuous straight waterfront promenade deck behind seawall (covers qd in [-11.5..+14.5], clean straight edge in 08b!)
    prom_mid = shore_ref + shore_dir * 115.0 - shore_sea * 13.0
    add_box_bm(bm_env, 5, (prom_mid.x, prom_mid.y, 0.15), (27.0, 540.0, 2.66), shore_ang, uv_scale=4.5)

    # Clean integrated granite quay bastion landing for VanmanniBridge (aligned to seawall -32.3 deg, NO blocky stub!)
    br_land = shore_ref + shore_dir * 149.0
    add_box_bm(bm_env, 2, (br_land.x, br_land.y, 0.0), (14.0, 24.0, 2.98), shore_ang, uv_scale=4.0)
    add_uv_plane_patch(bm_env, 4, (br_land.x, br_land.y, 1.54), (13.4, 23.4), shore_ang, uv_scale=4.0)

    # Wooden Waterfront Pier / Dock Deck along Torinranta quay (Kauppatori & Granaries basin)
    pier_mid = shore_ref + shore_dir * 42.0 + shore_sea * 5.8
    add_box_bm(bm_env, 6, (pier_mid.x, pier_mid.y, 1.08), (6.4, 128.0, 0.24), shore_ang, uv_scale=4.0)
    fender_c = pier_mid + shore_sea * 3.1
    add_box_bm(bm_env, 6, (fender_c.x, fender_c.y, 1.24), (0.28, 128.0, 0.22), shore_ang, uv_scale=3.0)
    for pk in range(15):
        pt = -20.0 + pk * 9.0
        pp = shore_ref + shore_dir * pt + shore_sea * 8.7
        add_cyl_bm(bm_env, 6, (pp.x, pp.y, 0.15), 0.22, 2.5, segs=6, uv_scale=2.0)

    # Dedicated UV-mapped Cobblestone Plazas (Mat_CobblePlaza, cleanly separated from seawall coping!)
    # 1) Kauppatori Market Square (starts strictly inland of seawall coping -> ZERO z-fighting!)
    kp_u_steps, kp_v_steps = 4, 8
    kp_verts = []
    for iv in range(kp_v_steps + 1):
        t_along = -68.0 + (iv / kp_v_steps) * 195.0
        row = []
        for iu in range(kp_u_steps + 1):
            d_in = -9.6 + (iu / kp_u_steps) * 33.1
            px_v = -340.0 + shore_dir.x * t_along - shore_sea.x * d_in
            py_v = 0.0 + shore_dir.y * t_along - shore_sea.y * d_in
            idx_k, _ = nearest_frame(px_v, py_v, frames)
            edge_frac = iu / kp_u_steps
            pz_v = 1.50 * (1.0 - edge_frac) + (frames[idx_k]["pos"].z + 0.02) * edge_frac
            row.append((bm_env.verts.new((px_v, py_v, pz_v)), d_in, t_along))
        kp_verts.append(row)
    for iv in range(kp_v_steps):
        for iu in range(kp_u_steps):
            a, b, c, d = (
                kp_verts[iv][iu],
                kp_verts[iv][iu + 1],
                kp_verts[iv + 1][iu + 1],
                kp_verts[iv + 1][iu],
            )
            f = bm_env.faces.new((a[0], b[0], c[0], d[0]))
            f.material_index = 4
            for lp, node in zip(f.loops, (a, b, c, d)):
                lp[uv_env].uv = (node[1] / 4.5, node[2] / 4.5)

    # 2) Rotuaari Pedestrian Cobblestone Plaza (non-overlapping central hub + 4 arms -> ZERO z-fighting!)
    rot_ang = math.radians(-33.5)
    r_ca, r_sa = math.cos(rot_ang), math.sin(rot_ang)
    add_terrain_conforming_patch(bm_env, 4, (-47.0, -122.6), (26.0, 26.0), rot_ang, frames, dz=-0.025, sub_u=2, sub_v=2, uv_scale=4.0)
    for du, dv, sw, sh in ((-28.0, 0.0, 30.0, 22.0), (28.0, 0.0, 30.0, 22.0), (0.0, -25.0, 22.0, 24.0), (0.0, 25.0, 22.0, 24.0)):
        rx_c = -47.0 + du * r_ca - dv * r_sa
        ry_c = -122.6 + du * r_sa + dv * r_ca
        add_terrain_conforming_patch(bm_env, 4, (rx_c, ry_c), (sw, sh), rot_ang, frames, dz=-0.025, sub_u=2, sub_v=2, uv_scale=4.0)

    # 3) Terrain-conforming Lush Parks (Franzén, Cathedral, City Hall, Otto Karhi, Pokkitörmä Ridge, West City Hall!)
    # Every park lawn sits at dz = -0.06 (+18 cm cleanly ABOVE Mat_CityGround at -0.24 -> ZERO ground poke-through!)
    parks = [
        ((104.0, 192.0), (108.0, 68.0), rot_ang, True),    # Franzen Park (Cathedral / Linnankatu)
        ((194.0, 162.0), (88.0, 72.0), rot_ang, False),    # Oulu Cathedral Churchyard Lawn
        ((65.0, 50.0), (68.0, 42.0), rot_ang, True),       # City Hall / Mannerheim East Park
        ((-36.0, 52.0), (46.0, 44.0), rot_ang, True),      # Mannerheim West Park (fills void left of City Hall!)
        ((-12.0, 224.0), (96.0, 82.0), rot_ang, True),     # Pokkitorma / Ainola Ridge Park (fills 03a/08a grey void!)
        ((136.4, -39.0), (72.0, 46.0), rot_ang, True),     # Otto Karhi Park (Hallituspuisto)
        ((-285.0, -50.0), (52.0, 48.0), rot_ang, False),   # Waterfront Green
        ((-32.0, -184.0), (74.0, 44.0), rot_ang, True),    # Rotuaari South Green Park (softens 08a void!)
    ]
    for (px, py), (sx, sy), ang, add_paths in parks:
        CITY_PARKS.append(((px, py), (sx, sy), ang))
        add_terrain_conforming_patch(bm_env, 1, (px, py), (sx, sy), ang, frames, dz=-0.06, sub_u=6, sub_v=4, uv_scale=10.0, clip_track_dist=8.2)
        if add_paths:
            # Crisscrossing Nordic gravel paths cleanly +4.5 cm above park grass (clip_track_dist=8.6 avoids asphalt!)
            add_terrain_conforming_patch(bm_env, 5, (px, py), (sx - 8.0, 2.8), ang, frames, dz=-0.015, sub_u=5, sub_v=1, uv_scale=3.5, clip_track_dist=8.6)
            add_terrain_conforming_patch(bm_env, 5, (px, py), (2.8, sy - 8.0), ang, frames, dz=-0.012, sub_u=1, sub_v=5, uv_scale=3.5, clip_track_dist=8.6)
            diag_len = math.hypot(sx - 16.0, sy - 16.0) * 0.80
            diag_ang = math.atan2(sy, sx)
            add_terrain_conforming_patch(bm_env, 5, (px, py), (diag_len, 2.2), ang + diag_ang, frames, dz=-0.010, sub_u=5, sub_v=1, uv_scale=3.5, clip_track_dist=8.6)
            add_terrain_conforming_patch(bm_env, 5, (px, py), (diag_len, 2.2), ang - diag_ang, frames, dz=-0.008, sub_u=5, sub_v=1, uv_scale=3.5, clip_track_dist=8.6)
            idx_c, _ = nearest_frame(px, py, frames)
            add_cyl_bm(bm_env, 5, (px, py, frames[idx_c]["pos"].z - 0.025), 5.2, 0.04, segs=14, uv_scale=3.5)

    # Cobblestone forecourt aprons at Cathedral west portico & directly beneath Oulu City Hall entrance yard!
    add_terrain_conforming_patch(bm_env, 4, (171.0, 174.0), (26.0, 22.0), rot_ang, frames, dz=-0.02, sub_u=2, sub_v=2, uv_scale=4.0, clip_track_dist=8.2)
    add_terrain_conforming_patch(bm_env, 4, (14.5, 56.5), (48.0, 28.0), rot_ang, frames, dz=-0.02, sub_u=3, sub_v=2, uv_scale=4.0, clip_track_dist=8.2)

    # Connecting asphalt roadway strip from Pokkitörmä outer approach to Merikosken Sillat south bridge abutment
    # Stops strictly > 10m clear of T3 Pokkitörmä track corner (-49.4, 298.8) so ZERO road overlap!
    add_uv_plane_patch(bm_env, 0, (-126.0, 326.0, 4.78), (15.0, 38.0), math.radians(-12.0), uv_scale=6.0)
    add_uv_plane_patch(bm_env, 0, (-94.0, 314.0, 4.76), (56.0, 13.0), math.radians(-14.0), uv_scale=6.0)

    # Organic Multi-Vertex Coastal Islands with Tiered Seawalls & Sloped Riprap Shoreline Banks
    # 1) Vanmanninsaari (Theatre (-426.9, 171.9) + Library Saari (-378.6, 252.8))
    # Raised cleanly to z = 1.38..1.48 m so VanmanniBridge lands FLUSH with tiered concrete quay seawall (theatre_waterfront.jpg!)
    add_organic_island_bm(
        bm_env, 1, 2, (-404.0, 212.0), rx=56.0, ry=92.0, rot_z=math.radians(-30.0),
        top_z=1.36, crown_dz=0.05, bank_w=5.5, base_z=-1.8, segs=20, seed=11, uv_scale=12.0,
    )
    # Tiered architectural concrete quay seawall & cobblestone cultural plaza connecting Theatre & Library Saari
    van_ang = math.radians(-30.0)
    add_box_bm(bm_env, 2, (-402.0, 212.0, 0.25), (55.0, 126.0, 2.38), van_ang, uv_scale=4.5)
    add_uv_plane_patch(bm_env, 4, (-402.0, 212.0, 1.48), (53.5, 124.5), van_ang, uv_scale=4.5)
    # Continuous waterfront promenade stone parapet & white railings along East (+X) & West (-X) plaza edges between Theatre & Library!
    v_ca, v_sa = math.cos(van_ang), math.sin(van_ang)
    for lx_r in (-26.4, 26.4):
        rx_w = -402.0 + lx_r * v_ca
        ry_w = 212.0 + lx_r * v_sa
        add_box_bm(bm_env, 2, (rx_w, ry_w, 1.78), (0.38, 44.0, 0.56), van_ang, uv_scale=3.0)
        add_box_bm(bm_env, 5, (rx_w, ry_w, 2.38), (0.14, 44.0, 0.10), van_ang, uv_scale=3.0)
        for ly_p in range(-20, 21, 5):
            px_p = -402.0 + lx_r * v_ca - ly_p * v_sa
            py_p = 212.0 + lx_r * v_sa + ly_p * v_ca
            add_box_bm(bm_env, 2, (px_p, py_p, 2.15), (0.14, 0.14, 0.55), van_ang)

    # 2) Pikisaari Island (organic forested artist island across the water)
    add_organic_island_bm(
        bm_env, 3, 2, (-595.0, 290.0), rx=128.0, ry=94.0, rot_z=math.radians(-18.0),
        top_z=1.45, crown_dz=1.85, bank_w=11.0, base_z=-2.0, segs=22, seed=23, uv_scale=16.0,
    )

    # 3) Linnansaari (Castle & Tahtitorni Observatory river island — tucked slightly W so bridge piers sit in water!)
    add_organic_island_bm(
        bm_env, 3, 2, (-168.0, 456.0), rx=66.0, ry=52.0, rot_z=math.radians(-20.0),
        top_z=1.35, crown_dz=0.75, bank_w=8.5, base_z=-2.0, segs=18, seed=37, uv_scale=14.0,
    )

    # 4) Tuira / Raatti curving north river bank (horizon landmass across Oulujoki) + connecting north bridge road!
    add_organic_island_bm(
        bm_env, 3, 2, (-45.0, 725.0), rx=440.0, ry=105.0, rot_z=math.radians(-4.0),
        top_z=1.95, crown_dz=2.90, bank_w=16.0, base_z=-2.2, segs=24, seed=51, uv_scale=22.0,
    )
    add_uv_plane_patch(bm_env, 0, (-56.0, 682.0, 4.95), (15.0, 64.0), math.radians(-12.0), uv_scale=6.0)

    create_mesh_obj(
        "City_TerrainAndParks", bm_env, col_city,
        [mat_ground, mat_park, mat_seawall, mat_island, mat_cobble, mat_path, mat_wood_deck],
    )

    # -----------------------------------------------------------------------
    # Extrude 317+ Real OpenStreetMap Building Footprints (strictly on dry land!)
    # -----------------------------------------------------------------------
    # 0 = shaded by the game's facade shader, 1 = flat roofing, 2 = standing-seam sheet metal
    bldg_mats = [
        make_mat("Mat_Facade", (0.82, 0.72, 0.56), roughness=0.8),
        make_mat("Mat_Bldg_Roof", (0.16, 0.17, 0.19), roughness=0.70),
        make_mat("Mat_Bldg_RoofMetal", (0.22, 0.24, 0.27), roughness=0.46, metallic=0.55),
    ]

    keep_clear = [
        (199.4, 160.0, 42.0),   # Oulu Cathedral
        (-343.3, -13.7, 34.0),  # Kauppahalli Market Hall
        (-315.1, 5.6, 18.0),    # Toripolliisi
        (-292.0, 58.0, 26.0),   # Torinranta Granaries North
        (-307.0, 34.0, 20.0),   # Torinranta Granaries South
        (-288.0, 127.0, 32.0),  # VanmanniBridge mainland landing pier
        (-426.9, 171.9, 52.0),  # Oulu Theatre
        (-378.6, 252.8, 42.0),  # Oulu Central Library Saari
        (14.1, 55.7, 27.0),     # Oulu City Hall
        (65.2, 179.4, 25.0),    # Oulun Lyseo
        (94.0, 195.1, 14.0),    # Franzen Park Bust
        (-47.0, -122.6, 20.0),  # Rotuaari Ball open pedestrian square
        (-160.0, 460.0, 32.0),  # Tahtitorni / Linnansaari
    ] + gs_clear_zones

    with open(OSM_PARSED_PATH, "r", encoding="utf-8") as fp:
        osm = json.load(fp)

    bm_bldg = bmesh.new()
    uv_layer = facades.facade_layers(bm_bldg)[0]
    extruded_count = 0
    skipped_track = 0
    skipped_water = 0
    pitched_count = 0
    bldg_bboxes = []  # for tree collision avoidance

    for b in osm["buildings"]:
        cx, cy = b["centroid"]
        if cx < -430.0 or cx > 635.0 or cy < -465.0 or cy > 350.0:
            continue

        bname = (b.get("name") or "").lower()
        if any(k in bname for k in HERO_OSM_REGEX):
            continue
        if any(math.hypot(cx - kx, cy - ky) < kr for kx, ky, kr in keep_clear):
            continue

        ring = clean_ring(b["pts"])
        if not ring:
            continue
        # Ensure Rotuaari Ball plaza stays open (no apartment wall jammed 2m behind the sculpture!)
        if any(math.hypot(p[0] - (-47.0), p[1] - (-122.6)) < 15.0 for p in ring):
            continue
        # Strictly exclude any OSM footprint whose centroid or vertices extend onto the water side of the seawall!
        if not is_on_mainland_land(cx, cy) or not all(is_on_mainland_land(p[0], p[1]) for p in ring):
            skipped_water += 1
            continue
        if not polygon_clear_of_track(ring, frames):
            skipped_track += 1
            continue

        area = abs(signed_area_2d(ring))
        # Skip ultra-tiny OSM shed/kiosk footprints (< 35 m^2) so they never extrude as skinny towers
        if area < 35.0:
            continue

        # Track bbox for tree placement clearance
        xs = [p[0] for p in ring]
        ys = [p[1] for p in ring]
        bldg_bboxes.append((min(xs) - 1.2, max(xs) + 1.2, min(ys) - 1.2, max(ys) + 1.2))

        idx_f, _ = nearest_frame(cx, cy, frames)
        gz = frames[idx_f]["pos"].z - 0.25

        levels = b.get("levels")
        h_tag = b.get("height")
        if h_tag and h_tag > 3.0:
            bh = min(float(h_tag), 28.0)
        elif levels and levels > 0:
            bh = min(float(levels) * 3.4, 28.0)
        elif area < 85.0:
            bh = 6.8  # compact 2-story Nordic timber/shop building
        else:
            bh = ((b["id"] % 3) + 3) * 3.4  # 3 to 5 floors deterministic

        z0 = gz - 0.5
        z1 = gz + bh

        obb_cx, obb_cy, obb_ls, obb_lt, obb_ang = compute_obb_2d(ring)
        obb_area = max(obb_ls * obb_lt, 1.0)
        fill_ratio = area / obb_area
        roof_shape = (b.get("roofShape") or "").lower()

        use_pitched = (
            (roof_shape in ("gabled", "hipped", "mansard", "gambrel") and fill_ratio >= 0.72)
            or (roof_shape != "flat" and bh <= 15.5 and fill_ratio >= 0.76 and (b["id"] % 5 != 0))
        )
        parapet_h = 0.0 if use_pitched else 0.52
        style = facades.pick_style(b["id"], bh, area, use_pitched)
        seed = facades.seed_for(b["id"])

        facades.add_shell(bm_bldg, 0, ring, z0, gz + 0.25, z1, seed, style, parapet=parapet_h, eaves=use_pitched)

        if not use_pitched:
            f_roof = bm_bldg.faces.new([bm_bldg.verts.new((px, py, z1)) for px, py in ring])
            f_roof.material_index = 1
            for tf in bmesh.ops.triangulate(bm_bldg, faces=[f_roof])["faces"]:
                tf.material_index = 1
                for lp in tf.loops:
                    lp[uv_layer].uv = (lp.vert.co.x / 8.0, lp.vert.co.y / 8.0)

        if use_pitched:
            rh = min(4.6, max(1.8, obb_lt * 0.36))
            over = 1.0
            gable = roof_shape == "gabled" or (b["id"] % 3 == 0 and obb_ls > obb_lt * 1.35)
            roof_box = ((obb_cx, obb_cy, z1), (obb_ls + over, obb_lt + over, rh), obb_ang)
            ca, sa = math.cos(obb_ang), math.sin(obb_ang)

            def roof_pt(u, v):
                return obb_cx + u * ca - v * sa, obb_cy + u * sa + v * ca

            if gable:
                add_gable_roof_bm(bm_bldg, 2, *roof_box)
                hu, hv = obb_ls * 0.5 + 0.52, obb_lt * 0.5 + 0.2
                for sgn in (-1.0, 1.0):
                    p0, p1 = roof_pt(sgn * hu, -sgn * hv), roof_pt(sgn * hu, sgn * hv)
                    apex = roof_pt(sgn * hu, 0.0)
                    facades.add_gable_wall(bm_bldg, 0, (*p0, z1 + 0.02), (*p1, z1 + 0.02), (*apex, z1 + rh * 0.93), gz, bh, seed, style)
            else:
                add_hipped_roof_bm(bm_bldg, 2, *roof_box)
            # Brick chimneys on the ridge and roof windows towards the streets
            for k in range(1 + (b["id"] % 3 if obb_ls > 16.0 else 0)):
                off = obb_ls * (0.20 - 0.22 * k) * (1.0 if b["id"] % 2 else -1.0)
                chx, chy = roof_pt(off, obb_lt * 0.07)
                facades.add_plain_box(bm_bldg, 0, (chx, chy, z1 + rh * 0.92), (1.15, 0.72, 1.9), obb_ang, seed, facades.STYLE_PLAIN_BRICK)
                facades.add_plain_box(bm_bldg, 0, (chx, chy, z1 + rh * 0.92 + 1.0), (1.35, 0.92, 0.14), obb_ang, seed, facades.STYLE_TRIM)
            if obb_lt > 9.0 and b["id"] % 3 != 1:
                n_d = int((obb_ls - 7.0) / 5.4)
                hv = (obb_lt + over) * 0.5
                for side in (-1.0, 1.0):
                    for k in range(n_d):
                        u = (k - (n_d - 1) * 0.5) * 5.4
                        inset = 0.26
                        dx, dy = roof_pt(u, side * hv * (1.0 - inset))
                        facades.add_dormer(bm_bldg, 0, 2, (dx, dy, z1 + rh * inset - 0.1), (-side * sa, side * ca), 1.45, 1.15, 2.6, seed)
            pitched_count += 1
        elif area > 160.0 and point_in_poly_2d(cx, cy, ring):
            hvac_w = min(6.2, max(2.4, obb_ls * 0.22))
            hvac_d = min(4.0, max(1.8, obb_lt * 0.22))
            hvac_h = 1.9 + (b["id"] % 3) * 0.45
            add_box_bm(bm_bldg, 2, (cx, cy, z1 + hvac_h * 0.5), (hvac_w, hvac_d, hvac_h), obb_ang, uv_scale=4.0)
            for k in range(3 if area > 420.0 else 1):
                off = hvac_w * (0.85 + 0.42 * k) * (1.0 if k % 2 else -1.0)
                sx2, sy2 = cx + math.cos(obb_ang) * off, cy + math.sin(obb_ang) * off
                if point_in_poly_2d(sx2, sy2, ring):
                    facades.add_plain_box(bm_bldg, 0, (sx2, sy2, z1 + 0.75), (1.1, 1.0, 1.5), obb_ang, seed, facades.STYLE_TRIM)

        CITY_RINGS.append(ring)
        extruded_count += 1

    # 1) Clustered historic Pikisaari wooden artist cottages & waterfront tar warehouses (concept_05 right, 02a, 08a!)
    pikisaari_houses = [
        (-522, 265, 16.0, 10.5, 6.2, 1, -22),
        (-538, 286, 13.5,  9.5, 5.4, 0, -15),
        (-552, 256, 17.5, 11.0, 6.8, 1, -20),
        (-568, 278, 14.0, 10.0, 5.8, 2, -18),
        (-548, 308, 15.0,  9.5, 5.6, 1, -12),
        (-586, 262, 16.5, 11.0, 6.4, 0, -18),
        (-594, 294, 18.0, 11.5, 6.8, 1, -20),
        (-614, 272, 14.5, 10.0, 5.6, 2, -16),
        (-632, 288, 16.0, 10.5, 6.0, 1, -22),
        (-574, 326, 15.5, 10.0, 6.0, 0, -14),
        (-606, 332, 14.0,  9.5, 5.5, 1, -18),
        (-638, 318, 16.0, 10.5, 6.2, 2, -20),
        (-658, 296, 13.5,  9.0, 5.2, 1, -15),
        (-562, 232, 14.5,  9.0, 5.4, 1, -24),
        (-598, 238, 15.0,  9.5, 5.6, 0, -18),
    ]
    for px, py, w, d, h, mi, ang_d in pikisaari_houses:
        ISLAND_HOUSES.append((px, py))
        z_base = 2.1
        ang = math.radians(ang_d)
        seed = {0: 0.93, 1: 0.90, 2: 0.86}[mi]  # tar-red and pale yellow cottages (see WOOD colours in Facade.ts)
        facades.add_shell(bm_bldg, 0, facades.box_ring(px, py, w, d, ang), z_base - 0.4, z_base, z_base + h, seed, facades.STYLE_WOOD, eaves=True)
        add_gable_roof_bm(bm_bldg, 2, (px, py, z_base + h), (w + 1.0, d + 1.0, 3.4), ang)
        for sgn in (-1.0, 1.0):
            c, sn = math.cos(ang), math.sin(ang)
            pt = lambda u, v: (px + u * c - v * sn, py + u * sn + v * c)  # noqa: E731
            hu = w * 0.5 + 0.52
            facades.add_gable_wall(bm_bldg, 0, (*pt(sgn * hu, -sgn * (d * 0.5 + 0.2)), z_base + h), (*pt(sgn * hu, sgn * (d * 0.5 + 0.2)), z_base + h), (*pt(sgn * hu, 0.0), z_base + h + 3.2), z_base, h, seed, facades.STYLE_WOOD)
        facades.add_plain_box(bm_bldg, 0, (px, py, z_base + h + 3.3), (0.9, 0.7, 1.6), ang, seed, facades.STYLE_PLAIN_BRICK)

    # 2) Tuira / Raatti North Shore Riverfront Skyline Blocks (fixes barren green oval in 03b & 08a!)
    tuira_blocks = [
        (-340, 715, 34, 16, 14.5, 2, -6),
        (-285, 725, 38, 18, 18.0, 0, -5),
        (-230, 718, 32, 16, 15.5, 3, -4),
        (-175, 728, 42, 18, 21.0, 4, -4),
        (-118, 720, 34, 16, 16.5, 1, -6),
        ( -15, 724, 38, 18, 19.5, 2, -4),
        (  45, 730, 44, 18, 22.0, 3, -3),
        ( 105, 722, 36, 16, 16.0, 0, -4),
        ( 162, 728, 40, 18, 18.5, 1, -4),
        ( 222, 720, 34, 16, 14.5, 2, -5),
        ( 280, 712, 32, 15, 13.0, 0, -6),
        (-255, 756, 36, 16, 17.0, 1, -5),
        (-150, 760, 40, 18, 22.5, 2, -4),
        (  15, 762, 42, 18, 24.0, 4, -3),
        ( 130, 758, 38, 16, 19.0, 3, -4),
    ]
    for tx, ty, tw, td, th, mi, ang_d in tuira_blocks:
        z_base = 2.6
        ISLAND_HOUSES.extend([(tx - tw * 0.3, ty), (tx + tw * 0.3, ty)])
        ang = math.radians(ang_d)
        pitched = th < 17.5
        style = [facades.STYLE_PLASTER, facades.STYLE_BRICK, facades.STYLE_PLASTER, facades.STYLE_BRICK, facades.STYLE_MODERN][mi]
        seed = facades.seed_for(int(tx) + 911)
        facades.add_shell(bm_bldg, 0, facades.box_ring(tx, ty, tw, td, ang), z_base - 0.4, z_base, z_base + th, seed, style, parapet=0.0 if pitched else 0.5, eaves=pitched)
        if pitched:
            add_hipped_roof_bm(bm_bldg, 2, (tx, ty, z_base + th), (tw + 1.0, td + 1.0, 3.2), ang)
        else:
            add_box_bm(bm_bldg, 1, (tx, ty, z_base + th - 0.1), (tw - 0.3, td - 0.3, 0.2), ang, uv_scale=8.0)

    # 3) Contextual Nordic Architectural Infill in sparse Pokkitörmä & West City Hall & South Rotuaari pockets (03a, 05b, 08a!)
    # Every infill building verified > 13m clear of track & all hero landmarks!
    infill_specs = [
        # Pokkitörmä historic wooden houses along ridge edge
        (-42.0, 260.0, 18.0, 11.5, 8.2, 0, -33.5),
        ( -8.0, 272.0, 20.0, 12.0, 9.6, 2, -33.5),
        ( 34.0, 256.0, 22.0, 12.5, 10.8, 1, -33.5),
        (-18.0, 172.0, 22.0, 13.0, 10.5, 2, -33.5),
        ( 16.0, 152.0, 24.0, 13.5, 11.2, 0, -33.5),
        # West of City Hall / Kirkkokatu historic corner blocks (fills 05b left void!)
        (-44.0,  22.0, 22.0, 13.0, 11.5, 2, -33.5),
        (-18.0,  18.0, 18.0, 12.0, 10.2, 0, -33.5),
        (-62.0,  82.0, 20.0, 13.0, 12.5, 1, -33.5),
        # South of Rotuaari blocks (softens 08a bottom void)
        ( 18.0, -172.0, 28.0, 15.0, 13.5, 2, -33.5),
        ( 58.0, -196.0, 26.0, 15.0, 14.0, 3, -33.5),
        (-82.0, -210.0, 24.0, 14.0, 12.5, 0, -33.5),
    ]
    for ix, iy, iw, idp, ih, mi, ang_d in infill_specs:
        if min_dist_to_track(ix, iy, frames) < 15.5:
            continue
        if any(math.hypot(ix - kx, iy - ky) < kr + 6.0 for kx, ky, kr in keep_clear):
            continue
        idx_in, _ = nearest_frame(ix, iy, frames)
        gz_in = frames[idx_in]["pos"].z - 0.15
        ang = math.radians(ang_d)
        seed = facades.seed_for(int(ix * 7 + iy) + 5000)
        style = facades.STYLE_WOOD if ih < 10.0 else (facades.STYLE_BRICK if mi in (1, 3) else facades.STYLE_PLASTER)
        z_wall = gz_in + 1.0
        facades.add_shell(bm_bldg, 0, facades.box_ring(ix, iy, iw, idp, ang), gz_in - 0.7, gz_in + 0.2, z_wall + ih, seed, style, eaves=True)
        add_hipped_roof_bm(bm_bldg, 2, (ix, iy, z_wall + ih), (iw + 1.0, idp + 1.0, 3.4), ang)
        CITY_RINGS.append(facades.box_ring(ix, iy, iw, idp, ang))
        bldg_bboxes.append((ix - iw * 0.55 - 1.5, ix + iw * 0.55 + 1.5, iy - idp * 0.55 - 1.5, iy + idp * 0.55 + 1.5))

    create_mesh_obj("City_BuildingBlocks", bm_bldg, col_city, bldg_mats)
    print(f"[City] Extruded {extruded_count} real OSM buildings + Pikisaari/Tuira/infill ({pitched_count} pitched/hipped roofs, skipped {skipped_track} track / {skipped_water} water-side).")
    return bldg_bboxes


# ---------------------------------------------------------------------------
# 3. Organic Instanced Props (oulu_props.glb) + Placement Metadata
# ---------------------------------------------------------------------------
def build_props_and_placements(frames, total_len, col_props, bldg_bboxes, gs_clear_zones):
    mat_pole = make_mat("Mat_LampPole", (0.20, 0.22, 0.25), roughness=0.40, metallic=0.82)
    mat_bulb = make_mat(
        "Mat_LampGlow", (1.0, 0.78, 0.36), roughness=0.15,
        emission_color=(1.0, 0.74, 0.30), emission_strength=4.5
    )
    mat_bollard = make_mat("Mat_QuayBollard", (0.16, 0.15, 0.15), roughness=0.58, metallic=0.65)
    mat_granite = make_mat("Mat_Granite", (0.45, 0.44, 0.42), roughness=0.80)

    # 2) Refined Nordic Streetlamp (Prop_Lamp: stepped base, tapered pole, curved swan-neck arm, cobra hood, glowing lens)
    bm_l = bmesh.new()
    add_cyl_bm(bm_l, 0, (0.0, 0.0, 0.55), 0.145, 1.10, segs=8, radius2=0.115)  # cast pedestal base
    add_cyl_bm(bm_l, 0, (0.0, 0.0, 3.15), 0.105, 4.20, segs=8, radius2=0.068)  # tapered steel shaft
    # Graceful curved swan-neck arm arching toward +X (inward toward roadway)
    arm_pts = [
        (Vector((0.0, 0.0, 5.18)), 0.065),
        (Vector((0.12, 0.0, 5.65)), 0.056),
        (Vector((0.45, 0.0, 6.02)), 0.048),
        (Vector((0.92, 0.0, 6.18)), 0.044),
        (Vector((1.36, 0.0, 6.14)), 0.042),
    ]
    for k in range(len(arm_pts) - 1):
        add_tube_segment_bm(bm_l, 0, arm_pts[k][0], arm_pts[k + 1][0], arm_pts[k][1], arm_pts[k + 1][1], segs=6)
    # Aerodynamic cobra-head luminaire hood + recessed warm glowing lens underneath
    add_box_bm(bm_l, 0, (1.54, 0.0, 6.14), (0.62, 0.28, 0.10), rot_y=math.radians(6.0))
    add_box_bm(bm_l, 0, (1.58, 0.0, 6.20), (0.44, 0.22, 0.06), rot_y=math.radians(6.0))
    add_box_bm(bm_l, 1, (1.56, 0.0, 6.07), (0.48, 0.20, 0.055), rot_y=math.radians(6.0))
    create_mesh_obj("Prop_Lamp", bm_l, col_props, [mat_pole, mat_bulb])

    # 3) Realistic Maritime Quay Mooring Bollard (Prop_Bollard)
    bm_b = bmesh.new()
    add_box_bm(bm_b, 2, (0.0, 0.0, 0.08), (0.58, 0.58, 0.16), uv_scale=1.5)         # granite plinth pad
    add_cyl_bm(bm_b, 0, (0.0, 0.0, 0.20), 0.22, 0.08, segs=8)                       # bolted iron flange
    add_cyl_bm(bm_b, 0, (0.0, 0.0, 0.46), 0.15, 0.44, segs=8, radius2=0.125)        # waisted mooring barrel
    add_cyl_bm(bm_b, 0, (0.0, 0.0, 0.74), 0.125, 0.14, segs=8, radius2=0.195)       # flared horn collar
    add_cyl_bm(bm_b, 1, (0.0, 0.0, 0.85), 0.195, 0.09, segs=8, radius2=0.155)       # domed mooring cap
    create_mesh_obj("Prop_Bollard", bm_b, col_props, [mat_bollard, mat_pole, mat_granite])

    # Placements
    trees, lamps, bollards = [], [], []
    n = len(frames)

    # Streetlamps spaced neatly along the circuit, avoiding start gantry at frame 0
    lamp_step = max(4, int(n / 90))
    for k, i in enumerate(range(2, n - 2, lamp_step)):
        f = frames[i]
        side = 1.0 if (k % 2 == 0) else -1.0
        p = f["pos"] + f["right"] * (side * 7.55)
        inward = -side * f["right"]
        yaw = math.atan2(inward.y, inward.x)
        lamps.append({"pos": b2t_vec(p.x, p.y, p.z + 0.15), "yaw": round(yaw, 4), "scale": 1.0})

    # Build exact terrain BVH so EVERY single tree plants cleanly into actual mesh Z (ZERO floating/sunken trees!)
    from mathutils.bvhtree import BVHTree
    bpy.context.view_layer.update()
    deps_p = bpy.context.evaluated_depsgraph_get()
    bvh_terr = BVHTree.FromObject(bpy.data.objects["City_TerrainAndParks"], deps_p)

    def sample_ground_z(tx, ty, fallback_z=None):
        loc, _, _, _ = bvh_terr.ray_cast(Vector((tx, ty, 30.0)), Vector((0.0, 0.0, -1.0)))
        if loc is not None:
            return loc.z - 0.06
        return fallback_z

    def point_clear_for_tree(tx, ty):
        if not is_on_mainland_land(tx, ty):
            return False
        if min_dist_to_track(tx, ty, frames) < 10.6:
            return False
        # Keep Oulu Cathedral West Doric Portico approach sightline 100% UNOBSTRUCTED from Linnankatu (A7, 04)!
        if 132.0 <= tx <= 198.0 and 150.0 <= ty <= 208.0:
            return False
        # Keep City Hall front entrance & flowerbed sightline 100% clear (A7, 05b)!
        if -4.0 <= tx <= 34.0 and 38.0 <= ty <= 72.0:
            return False
        # Clear of hero landmarks & grandstands
        if (
            math.hypot(tx - 199.4, ty - 160.0) < 35.0
            or math.hypot(tx - 14.1, ty - 55.7) < 30.0
            or math.hypot(tx - 65.2, ty - 179.4) < 26.0
            or math.hypot(tx - (-343.3), ty - (-13.7)) < 32.0
            or math.hypot(tx - 94.0, ty - 195.1) < 8.5  # Franzen Bust plaza center
            or math.hypot(tx - (-47.0), ty - (-122.6)) < 8.5  # Rotuaari Ball open square center
        ):
            return False
        for gx, gy, gr in gs_clear_zones:
            if math.hypot(tx - gx, ty - gy) < gr + 2.0:
                return False
        for x0, x1, y0, y1 in bldg_bboxes:
            if x0 <= tx <= x1 and y0 <= ty <= y1:
                return False
        return True

    # Lush Nordic silver-birch groves in Oulu's iconic downtown parks (including Pokkitörmä Ridge & West City Hall!)
    park_centers = [
        (104.0, 192.0, 46.0, 28.0, 34),   # Franzen Park (Cathedral portico sightline kept open!)
        (65.0, 50.0, 30.0, 18.0, 18),     # City Hall East Park
        (-36.0, 52.0, 20.0, 18.0, 12),    # Mannerheim West Park (left of City Hall in 05b!)
        (-12.0, 224.0, 44.0, 36.0, 26),   # Pokkitorma / Ainola Ridge Park (fills 03a/08a grey void!)
        (136.4, -39.0, 32.0, 20.0, 20),   # Otto Karhi Park
        (-285.0, -50.0, 22.0, 20.0, 10),  # Waterfront Green
        (-32.0, -184.0, 32.0, 18.0, 14),  # Rotuaari South Green
    ]
    for cx, cy, rx, ry, count in park_centers:
        placed, tries = 0, 0
        while placed < count and tries < count * 12:
            tries += 1
            tx = cx + random.uniform(-rx, rx)
            ty = cy + random.uniform(-ry, ry)
            if not point_clear_for_tree(tx, ty):
                continue
            idx_t, _ = nearest_frame(tx, ty, frames)
            tz = sample_ground_z(tx, ty, frames[idx_t]["pos"].z - 0.06)
            trees.append({
                "pos": b2t_vec(tx, ty, tz),
                "yaw": round(random.uniform(0, math.tau), 3),
                "scale": round(random.uniform(0.88, 1.48), 3),
            })
            placed += 1

    # Avenue trees along boulevards + dedicated golden-lit birch row along Saaristonkatu right sidewalk (06a / concept_04!)
    for i in range(0, n, 8):
        f = frames[i]
        for side in (-1.0, 1.0):
            if random.random() < 0.44:
                p = f["pos"] + f["right"] * (side * 10.8)
                if point_clear_for_tree(p.x, p.y):
                    tz = sample_ground_z(p.x, p.y, p.z - 0.06)
                    trees.append({
                        "pos": b2t_vec(p.x, p.y, tz),
                        "yaw": round(random.uniform(0, math.tau), 3),
                        "scale": round(random.uniform(0.85, 1.32), 3),
                    })
    # Ensure Saaristonkatu sunset corridor (frames 360..408) has graceful trees on right (+1.0) sidewalk (concept_04!)
    for i in range(362, 408, 6):
        f = frames[i]
        p = f["pos"] + f["right"] * 9.8
        if is_on_mainland_land(p.x, p.y) and not any(x0 <= p.x <= x1 and y0 <= p.y <= y1 for x0, x1, y0, y1 in bldg_bboxes):
            tz = sample_ground_z(p.x, p.y, p.z - 0.04)
            trees.append({
                "pos": b2t_vec(p.x, p.y, tz),
                "yaw": round(random.uniform(0, math.tau), 3),
                "scale": round(random.uniform(0.95, 1.28), 3),
            })

    # Rotuaari Ball open square framing birches (06b)
    for rx_t, ry_t in ((-36.0, -116.0), (-58.0, -129.0), (-41.0, -134.0), (-53.0, -111.0)):
        tz = sample_ground_z(rx_t, ry_t, 3.0)
        trees.append({"pos": b2t_vec(rx_t, ry_t, tz), "yaw": round(random.uniform(0, math.tau), 3), "scale": round(random.uniform(0.95, 1.25), 3)})

    # Vänmanninsaari Cultural Park trees right between Oulu Theatre & Library Saari (A4, 02a/02b, theatre_waterfront.jpg!)
    van_trees = [
        (-405, 206), (-394, 210), (-415, 214), (-388, 222), (-408, 224),
        (-398, 200), (-418, 204), (-382, 212), (-402, 218), (-412, 228),
        (-428, 222), (-386, 202),
    ]
    for tx, ty in van_trees:
        tz = sample_ground_z(tx, ty, 1.44)
        trees.append({"pos": b2t_vec(tx, ty, tz), "yaw": round(random.uniform(0, math.tau), 3), "scale": round(random.uniform(1.10, 1.65), 3)})

    # Lush Coastal birches on Pikisaari, Linnansaari & full Tuira North Shore wooded riverfront (A4, A5, 02a, 03b, 08a!)
    island_xy = [
        # Pikisaari shoreline & artist village trees (24 trees)
        (-510, 260), (-518, 285), (-526, 245), (-540, 232), (-558, 242), (-575, 225),
        (-598, 224), (-620, 238), (-642, 252), (-665, 268), (-672, 295), (-658, 322),
        (-635, 340), (-608, 352), (-578, 348), (-550, 336), (-530, 318), (-560, 272),
        (-582, 286), (-612, 296), (-640, 278), (-590, 316), (-546, 286), (-620, 312),
        # Linnansaari Castle island perimeter trees (10 trees)
        (-138, 434), (-188, 430), (-202, 460), (-194, 484), (-145, 488),
        (-128, 462), (-170, 422), (-212, 444), (-178, 492), (-140, 418),
    ]
    # Tuira / Raatti North Shore wooded treeline spanning full riverfront (-400..+320, y ~ 655..705)!
    for k_t in range(38):
        tx = -395.0 + k_t * 19.2 + random.uniform(-6.0, 6.0)
        # Keep bridge road corridor (-68..-44) clear
        if -72.0 <= tx <= -40.0:
            continue
        ty = 668.0 + random.uniform(-12.0, 32.0)
        island_xy.append((tx, ty))

    # Dense mixed forest on the islands and the far bank: spruce behind, birch at the water's edge.
    forest = random.Random(20261223)
    first_forest = len(island_xy)
    for (fx, fy, frx, fry, frot), count in (
        ((-604.0, 300.0, 112.0, 78.0, -18.0), 150),
        ((-168.0, 456.0, 52.0, 38.0, -20.0), 26),
        ((-45.0, 742.0, 420.0, 74.0, -4.0), 250),
    ):
        ca_f, sa_f = math.cos(math.radians(frot)), math.sin(math.radians(frot))
        for _ in range(count):
            r_f, a_f = math.sqrt(forest.random()), forest.uniform(0, math.tau)
            u_f, v_f = r_f * frx * math.cos(a_f), r_f * fry * math.sin(a_f)
            tx, ty = fx + u_f * ca_f - v_f * sa_f, fy + u_f * sa_f + v_f * ca_f
            if -74.0 <= tx <= -38.0 and ty > 600.0:
                continue
            if any(math.hypot(tx - hx, ty - hy) < 13.5 for hx, hy in ISLAND_HOUSES):
                continue
            if math.hypot(tx + 160.0, ty - 460.0) < 22.0:
                continue
            island_xy.append((tx, ty))

    # Woods along the inland edge of the map close the horizon behind the last houses.
    belt = random.Random(4711)
    for t_b in range(0, 3300, 6):
        for row_b in range(2):
            along_b, deep = t_b + belt.uniform(-3, 3), 14.0 + row_b * 9.0 + belt.uniform(-4, 4)
            if along_b < 960.0:
                bx, by = 860.0 - deep, 340.0 - along_b  # east
            elif along_b < 2240.0:
                bx, by = 860.0 - (along_b - 960.0), -620.0 + deep  # south
            else:
                bx, by = -435.0 + deep, -620.0 + (along_b - 2240.0)  # west
            if quay_distance(bx, by) > 12.0 and by < 335.0:
                island_xy.append((bx, by))

    for k_i, (tx, ty) in enumerate(island_xy):
        tz = sample_ground_z(tx, ty, None)
        if tz is None or tz < 0.35:
            continue
        tree = {"pos": b2t_vec(tx, ty, tz)}
        if k_i < first_forest:
            tree["yaw"] = round(random.uniform(0, math.tau), 3)
            tree["scale"] = round(random.uniform(1.05, 1.65), 3)
        else:
            tree["yaw"] = round(forest.uniform(0, math.tau), 3)
            tree["scale"] = round(forest.uniform(0.9, 1.75), 3)
            tree["kind"] = 4 if forest.random() < 0.62 else forest.choice((0, 1))
        trees.append(tree)

    # Maritime quay mooring bollards aligned precisely along the Torinranta granite seawall coping
    shore_dir = Vector((0.5345, 0.8452, 0.0))
    shore_sea = Vector((-0.8452, 0.5345, 0.0))
    shore_ref = Vector((-340.0, 0.0, 0.0)) + shore_sea * 11.5
    shore_yaw = math.radians(-32.3)
    for k in range(28):
        t_along = -95.0 + (k / 27.0) * 335.0
        bp = shore_ref + shore_dir * t_along + shore_sea * 2.15
        bollards.append({"pos": b2t_vec(bp.x, bp.y, 1.56), "yaw": round(shore_yaw, 4), "scale": 1.0})

    print(f"[Props] Lamps: {len(lamps)}, Trees: {len(trees)}, Bollards: {len(bollards)}")
    life = street_life.place(
        frames, CITY_RINGS, trees, lamps, CITY_PARKS, b2t_vec, sample_ground_z,
        lambda x, y: min_dist_to_track(x, y, frames), is_on_mainland_land, point_in_poly_2d, quay_distance,
    )
    return {"trees": trees, "lamps": lamps, "bollards": bollards, **life}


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
        export_vertex_color="ACTIVE",
    )
    poly_count = sum(len(o.data.polygons) for o in col.objects if o.type == "MESH")
    size_kb = os.path.getsize(filepath) / 1024.0
    print(f"[Export] {os.path.basename(filepath):22s} | objects={len(col.objects):2d} | polys={poly_count:6d} | size={size_kb:7.1f} KB")
    return poly_count


def write_track_meta(frames, total_len, prop_placements):
    spline_points = []
    for f in frames:
        spline_points.append({
            "pos": b2t_vec(f["pos"].x, f["pos"].y, f["pos"].z),
            "tang": b2t_vec(f["tang"].x, f["tang"].y, 0.0),
            "right": b2t_vec(f["right"].x, f["right"].y, 0.0),
            "s": round(f["s"], 3),
            "curv": round(f["curv"], 5),
        })

    raw_landmarks = [
        ("Kauppatori & Toripolliisi", "Market Square Waterfront", -315.1, 5.6, 1.5, 75.0),
        ("Oulun Kauppahalli", "Historic 1901 Market Hall", -343.3, -13.7, 1.5, 60.0),
        ("Oulun Teatteri & Saari", "Vanmanninsaari Waterfront", -405.0, 200.0, 1.5, 105.0),
        ("Pokkitorma", "Historic Ridge & Oulujoki Estuary", -49.4, 298.8, 5.2, 65.0),
        ("Oulun Tuomiokirkko", "Oulu Cathedral (56.5m Spire, 1832)", 199.4, 160.0, 5.4, 85.0),
        ("Oulun Kaupungintalo", "Neo-Renaissance City Hall (1886)", 14.1, 55.7, 4.2, 75.0),
        ("Rotuaari & Valkea", "Downtown Pedestrian Core", -47.0, -122.6, 3.0, 75.0),
    ]

    landmarks = []
    for name, sub, mx, my, mz, rad in raw_landmarks:
        t_idx, _ = nearest_frame(mx, my, frames)
        landmarks.append({
            "name": name,
            "sub": sub,
            "pos": b2t_vec(mx, my, mz),
            "radius": rad,
            "trackIdx": int(t_idx),
            "trackS": round(frames[t_idx]["s"], 2),
        })

    meta = {
        "name": "Oulu Route #1 — Torinranta, Cathedral & City Hall GP",
        "totalLength": round(total_len, 2),
        "halfWidth": 6.0,
        "points": spline_points,
        "landmarks": landmarks,
        "props": prop_placements,
    }
    out_path = os.path.join(PUBLIC_DIR, "track_meta.json")
    with open(out_path, "w", encoding="utf-8") as fp:
        json.dump(meta, fp, separators=(",", ":"))
    print(f"[Meta] Wrote {out_path} ({os.path.getsize(out_path)/1024:.1f} KB), totalLength={total_len:.1f}m, points={len(spline_points)}")


def main():
    reset_scene()
    col_track = get_or_create_collection("OuluTrack")
    col_city = get_or_create_collection("OuluCity")
    col_props = get_or_create_collection("OuluProps")

    frames, total_len = build_filleted_loop(RAW_WAYPOINTS, samples_target=460)
    print(f"[Spline] Built closed Oulu circuit: {total_len:.1f} m ({len(frames)} samples)")

    gs_clear_zones = build_track(frames, total_len, col_track)
    bldg_bboxes = build_city(frames, col_city, gs_clear_zones)
    prop_placements = build_props_and_placements(frames, total_len, col_props, bldg_bboxes, gs_clear_zones)

    blend_path = os.path.join(SCENES_DIR, "oulu_course.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)
    print(f"[Save] Saved {blend_path}")

    p_track = export_collection_glb(col_track, os.path.join(MODELS_DIR, "oulu_track.glb"))
    p_city = export_collection_glb(col_city, os.path.join(MODELS_DIR, "oulu_city.glb"))
    p_props = export_collection_glb(col_props, os.path.join(MODELS_DIR, "oulu_props.glb"))
    col_life = get_or_create_collection("OuluLife")
    street_life.build_models(col_life, make_mat)
    p_life = export_collection_glb(col_life, os.path.join(MODELS_DIR, "oulu_life.glb"))
    total_polys = p_track + p_city + p_props + p_life
    print(f"[Total] {total_polys} polys")
    write_track_meta(frames, total_len, prop_placements)


if __name__ == "__main__":
    main()
