"""Building shells for the Oulu city model.

Every wall is one flat quad; windows, doors, shopfronts and cladding are drawn by the game's facade shader
(src/game/render/Facade.ts). The shell carries what the shader needs in extra UV layers:

  UVMap   metres along the wall, metres above the pavement
  Facade  wall length and wall height in metres
  Style   per-building random number (0..1), wall style (see STYLE_*)

Cornices and eaves are real geometry so that rooflines read as built, not as cut-out boxes.
"""

import math

from mathutils import Vector

STYLE_PLASTER = 0
STYLE_BRICK = 1
STYLE_WOOD = 2
STYLE_MODERN = 3
STYLE_TRIM = 4
STYLE_PLAIN_BRICK = 5


def facade_layers(bm):
    uv = bm.loops.layers.uv
    return (
        uv.get("UVMap") or uv.new("UVMap"),
        uv.get("Facade") or uv.new("Facade"),
        uv.get("Style") or uv.new("Style"),
    )


def pick_style(building_id, height, area, pitched):
    """Deterministic style for a building: timber when small, plaster and brick downtown, some modern blocks."""
    r = (building_id * 2654435761 % 4294967296) / 4294967296.0
    if height <= 8.6 and area < 520.0:
        return STYLE_WOOD if r < 0.62 else STYLE_PLASTER
    if pitched:
        return STYLE_PLASTER if r < 0.66 else STYLE_BRICK
    if r < 0.40:
        return STYLE_PLASTER
    return STYLE_BRICK if r < 0.70 else STYLE_MODERN


def seed_for(building_id):
    return round(((building_id * 40503) % 9973) / 9973.0, 4)


def _face(bm, layers, mat, pts, uvs, size, seed, style):
    f = bm.faces.new([bm.verts.new(p) for p in pts])
    f.material_index = mat
    for loop, uv in zip(f.loops, uvs):
        loop[layers[0]].uv = uv
        loop[layers[1]].uv = size
        loop[layers[2]].uv = (seed, float(style))
    return f


def _offset_ring(ring, d):
    """Counter-clockwise ring pushed outwards by d metres with mitred corners."""
    n = len(ring)
    out = []
    for i in range(n):
        p0, p1, p2 = Vector(ring[i - 1]), Vector(ring[i]), Vector(ring[(i + 1) % n])
        a = (p1 - p0).normalized()
        b = (p2 - p1).normalized()
        na, nb = Vector((a.y, -a.x)), Vector((b.y, -b.x))
        m = na + nb
        if m.length < 0.3:
            m = nb
        m.normalize()
        k = d / max(0.45, m.dot(nb))
        out.append((p1.x + m.x * k, p1.y + m.y * k))
    return out


def add_shell(bm, mat, ring, z_bottom, z_ground, z_top, seed, style, parapet=0.0, eaves=False):
    """Walls, cornice and parapet for a counter-clockwise footprint."""
    layers = facade_layers(bm)
    n = len(ring)
    height = z_top - z_ground
    wall_top = z_top - (0.55 if style != STYLE_MODERN else 0.30)

    for i in range(n):
        (x0, y0), (x1, y1) = ring[i], ring[(i + 1) % n]
        length = math.hypot(x1 - x0, y1 - y0)
        if length < 0.02:
            continue
        _face(
            bm, layers, mat,
            [(x0, y0, z_bottom), (x1, y1, z_bottom), (x1, y1, wall_top), (x0, y0, wall_top)],
            [(0, z_bottom - z_ground), (length, z_bottom - z_ground), (length, wall_top - z_ground), (0, wall_top - z_ground)],
            (length, height), seed, style,
        )

    # Cornice profile: (metres outwards, height), ending at the parapet or tucked under the eaves.
    if style == STYLE_MODERN:
        prof = [(0.0, wall_top), (0.06, wall_top + 0.02), (0.06, z_top + parapet), (-0.28, z_top + parapet), (-0.28, z_top - 0.02)]
    elif style == STYLE_WOOD:
        prof = [(0.0, wall_top), (0.05, wall_top + 0.02), (0.05, z_top - 0.16), (0.42, z_top - 0.10), (0.42, z_top + 0.02)]
    else:
        prof = [(0.0, wall_top), (0.09, wall_top + 0.05), (0.09, wall_top + 0.20), (0.22, wall_top + 0.30), (0.42, z_top - 0.12), (0.42, z_top + 0.03)]
    if style not in (STYLE_MODERN,) and not eaves:
        prof += [(0.05, z_top + 0.07), (0.05, z_top + parapet), (-0.26, z_top + parapet), (-0.26, z_top - 0.02)]

    rings = [_offset_ring(ring, d) for d, _ in prof]
    for k in range(len(prof) - 1):
        za, zb = prof[k][1], prof[k + 1][1]
        ra, rb = rings[k], rings[k + 1]
        for i in range(n):
            j = (i + 1) % n
            length = math.hypot(ring[j][0] - ring[i][0], ring[j][1] - ring[i][1])
            if length < 0.02:
                continue
            _face(
                bm, layers, mat,
                [(ra[i][0], ra[i][1], za), (ra[j][0], ra[j][1], za), (rb[j][0], rb[j][1], zb), (rb[i][0], rb[i][1], zb)],
                [(0, za - z_ground), (length, za - z_ground), (length, zb - z_ground), (0, zb - z_ground)],
                (length, height), seed, STYLE_TRIM,
            )


def box_ring(cx, cy, w, d, angle):
    c, s = math.cos(angle), math.sin(angle)
    return [(cx + x * c - y * s, cy + x * s + y * c) for x, y in ((-w / 2, -d / 2), (w / 2, -d / 2), (w / 2, d / 2), (-w / 2, d / 2))]


def add_plain_box(bm, mat, center, size, angle, seed, style):
    """Chimneys and roof machinery: a box with no windows."""
    layers = facade_layers(bm)
    x, y, z = center
    w, d, h = size
    ring = box_ring(x, y, w, d, angle)
    z0, z1 = z - h / 2, z + h / 2
    for i in range(4):
        (x0, y0), (x1, y1) = ring[i], ring[(i + 1) % 4]
        length = math.hypot(x1 - x0, y1 - y0)
        _face(bm, layers, mat, [(x0, y0, z0), (x1, y1, z0), (x1, y1, z1), (x0, y0, z1)],
              [(0, 0), (length, 0), (length, h), (0, h)], (length, h), seed, style)
    _face(bm, layers, mat, [(px, py, z1) for px, py in ring], [(0, 0), (w, 0), (w, d), (0, d)], (w, d), seed, style)


def add_gable_wall(bm, mat, a, b, apex, z_ground, height, seed, style):
    """Triangle of wall under a gable."""
    layers = facade_layers(bm)
    length = math.hypot(b[0] - a[0], b[1] - a[1])
    _face(bm, layers, mat, [a, b, apex],
          [(0, a[2] - z_ground), (length, b[2] - z_ground), (length / 2, apex[2] - z_ground)], (1.0, height), seed, style)


def add_dormer(bm, wall_mat, roof_mat, base, out_dir, width, height, depth, seed):
    """Small gabled roof window. base = middle of the front sill, out_dir = unit vector facing the street."""
    layers = facade_layers(bm)
    ox, oy = out_dir
    sx, sy = -oy, ox
    bx, by, bz = base
    hw = width / 2
    left = (bx - sx * hw, by - sy * hw)
    right = (bx + sx * hw, by + sy * hw)
    back = (-ox * depth, -oy * depth)
    z1 = bz + height
    peak = z1 + width * 0.38
    _face(bm, layers, wall_mat, [(*left, bz), (*right, bz), (*right, z1), (*left, z1)],
          [(0, 40), (width, 40), (width, 40 + height), (0, 40 + height)], (width, height), seed, STYLE_WOOD)
    _face(bm, layers, wall_mat, [(*left, z1), (*right, z1), (bx, by, peak)], [(0, 0), (width, 0), (hw, 0.5)], (width, 1), seed, STYLE_TRIM)
    for p, q in ((right, (right[0] + back[0], right[1] + back[1])), ((left[0] + back[0], left[1] + back[1]), left)):
        _face(bm, layers, wall_mat, [(*p, bz), (*q, bz), (*q, z1), (*p, z1)], [(0, 0), (depth, 0), (depth, height), (0, height)], (depth, height), seed, STYLE_TRIM)
    e = 0.14
    fx, fy = bx + ox * e, by + oy * e
    for sgn in (-1, 1):
        px, py = fx + sx * (hw + e) * sgn, fy + sy * (hw + e) * sgn
        quad = [(px, py, z1 - 0.06), (px + back[0], py + back[1], z1 - 0.06), (fx + back[0], fy + back[1], peak + 0.05), (fx, fy, peak + 0.05)]
        if sgn < 0:
            quad.reverse()
        f = _face(bm, layers, roof_mat, quad, [(0, 0), (depth / 6, 0), (depth / 6, width / 6), (0, width / 6)], (1, 1), seed, STYLE_TRIM)
        del f
