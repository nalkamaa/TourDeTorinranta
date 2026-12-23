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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import car_body  # noqa: E402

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
    r_rim = 0.264
    hw = tire_w * 0.5

    # 1. High-Res 40-Segment Sculpted Rounded-Shoulder Tire
    tire_prof = [
        (-hw * 0.90, r_rim - 0.005),
        (-hw * 1.00, r_rim + 0.015),
        (-hw * 1.03, r_rim + 0.038),
        (-hw * 0.96, r_tire - 0.014),
        (-hw * 0.82, r_tire),
        (-hw * 0.28, r_tire),
        ( hw * 0.28, r_tire),
        ( hw * 0.82, r_tire),
        ( hw * 0.96, r_tire - 0.014),
        ( hw * 1.03, r_rim + 0.038),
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

    car_body.build_car(body_mats)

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
