"""Fetch CC0 photo-scanned surfaces and the evening sky from Poly Haven and pack them for the game.

    pip install numpy opencv-python-headless
    python scripts/fetch_surfaces.py [cache dir]

Writes public/textures/<name>_{col,nor,arm}.webp (arm = occlusion, roughness, metalness) and
public/textures/sky_evening.webp. All sources are CC0 (https://polyhaven.com/license).
"""
import os
import sys
import urllib.error
import urllib.request

os.environ.setdefault("OPENCV_IO_ENABLE_OPENEXR", "1")
import cv2
import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
OUT = os.path.join(ROOT, "public", "textures")
CACHE = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, ".asset-cache")

# game name -> (Poly Haven asset, output size)
SURFACES = {
    "asphalt": ("asphalt_pit_lane", 1024),
    "cracked": ("asphalt_02", 1024),
    "sidewalk": ("rectangular_paving", 1024),
    "setts": ("cobblestone_pavement", 1024),
    "plaster": ("painted_plaster_wall", 1024),
    "brick": ("red_brick_03", 1024),
    "boards": ("wood_plank_wall", 1024),
    "concrete": ("brushed_concrete", 1024),
    "formwork": ("concrete_wall_006", 1024),
    "grass": ("leafy_grass", 1024),
    "leaves": ("forest_leaves_02", 1024),
    "granite": ("granite_tile_03", 512),
    "rubble": ("old_stone_wall", 512),
}
SKY = "kloppenheim_06_puresky"


def fetch(url, name):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, name)
    if not os.path.exists(path):
        req = urllib.request.Request(url, headers={"User-Agent": "asset-fetch"})
        with urllib.request.urlopen(req, timeout=120) as r, open(path + ".part", "wb") as f:
            f.write(r.read())
        os.replace(path + ".part", path)
    return path


def level_normals(img):
    """Take out the slow tilt across a scan. In the low sun even 1 % shows up as a stripe on every repeat."""
    n = img.astype(np.float32)
    size = n.shape[0]
    tiled = np.tile(n[:, :, 1:], (3, 3, 1))
    slow = cv2.GaussianBlur(cv2.resize(tiled, None, fx=0.125, fy=0.125, interpolation=cv2.INTER_AREA), (0, 0), size / 8 / 10)
    slow = cv2.resize(slow, (size * 3, size * 3), interpolation=cv2.INTER_LINEAR)[size:2 * size, size:2 * size]
    n[:, :, 1:] += 127.5 - slow
    return np.clip(n + 0.5, 0, 255).astype(np.uint8)


def surface(name, asset, size):
    base = f"https://dl.polyhaven.org/file/ph-assets/Textures/jpg/1k/{asset}/{asset}"
    for suffix, tags, quality in (("col", ("diff", "col", "diffuse"), 84), ("nor", ("nor_gl",), 88), ("arm", ("arm",), 80)):
        for tag in tags:
            try:
                path = fetch(f"{base}_{tag}_1k.jpg", f"{asset}_{tag}.jpg")
                break
            except urllib.error.HTTPError:
                continue
        else:
            raise SystemExit(f"{asset}: no {suffix} map")
        img = cv2.imread(path, cv2.IMREAD_COLOR)
        if img.shape[0] != size:
            img = cv2.resize(img, (size, size), interpolation=cv2.INTER_AREA)
        if suffix == "nor":
            img = level_normals(img)
        cv2.imwrite(os.path.join(OUT, f"{name}_{suffix}.webp"), img, [cv2.IMWRITE_WEBP_QUALITY, quality])


def sky():
    """Upper hemisphere, sun turned to the centre, graded towards a Nordic late-evening palette.

    Rows are spaced by sqrt(elevation) so the horizon keeps most of the pixels. Colour is stored as
    (x / (1 + x)) ^ (1 / 2.2), which the sky shader inverts.
    """
    path = fetch(f"https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/4k/{SKY}_4k.hdr", f"{SKY}_4k.hdr")
    src = cv2.imread(path, cv2.IMREAD_UNCHANGED)[:, :, 2::-1].astype(np.float32)
    h, w = src.shape[:2]
    lum = src @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    low = lum[: h // 2]
    sun_y, sun_x = np.unravel_index(cv2.GaussianBlur(low, (0, 0), 9).argmax(), low.shape)
    sun_elev = 90 - 180 * sun_y / h
    src = np.roll(src, w // 2 - sun_x, axis=1)

    out_w, out_h = 4096, 1024
    v = (np.arange(out_h) + 0.5) / out_h
    elev = 90 * (1 - v) ** 2  # row 0 = zenith
    my = ((90 - elev) / 180 * h - 0.5).astype(np.float32)
    mx = ((np.arange(out_w) + 0.5) / out_w * w - 0.5).astype(np.float32)
    img = cv2.remap(src, np.tile(mx, (out_h, 1)), np.tile(my[:, None], (1, out_w)), cv2.INTER_AREA)

    # The photo's own horizon was painted out below ~3 deg; soften those streaks into plain haze.
    soft = img.copy()
    pad = np.concatenate([img[-260:, -600:], img[-260:], img[-260:, :600]], axis=1)
    soft[-260:] = cv2.GaussianBlur(pad, (0, 0), 90, sigmaY=6)[:, 600:-600]
    mix = np.clip((3.6 - elev) / 2.6, 0, 1)[:, None, None] ** 0.7
    img = img * (1 - mix) + soft * mix

    # Expose so a mid-sky pixel sits near 0.25.
    img *= 0.25 / np.median(img @ np.array([0.2126, 0.7152, 0.0722], np.float32))
    az = (np.arange(out_w) + 0.5) / out_w * 2 * np.pi - np.pi
    toward = np.clip(np.cos(az) * 0.5 + 0.5, 0, 1)[None, :, None] ** 1.6
    e = elev[:, None, None]
    low_band = np.exp(-e / 11.0)
    wide_band = np.exp(-e / 34.0)
    # Warm the air near the horizon and around the sun; keep the opposite sky a dusky rose-blue.
    warm = np.array([1.34, 0.80, 0.46], np.float32)
    rose = np.array([1.16, 0.88, 0.86], np.float32)
    blue = np.array([0.80, 0.90, 1.08], np.float32)
    grade = blue + (rose - blue) * wide_band * 0.8 + (warm - rose) * np.clip(low_band * 0.75 + wide_band * toward * 0.75, 0, 1)
    grey = img @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    # Lit cloud tops take the sun's colour more than the clear sky behind them.
    cloud = np.clip(1.2 - (img[..., 2] - img[..., 0]) / (grey + 1e-3) * 1.6, 0, 1)[..., None]
    img = img * grade * (1 + cloud * (np.array([0.16, -0.02, -0.16], np.float32) * (0.5 + toward)))
    img *= 1 - 0.30 * np.clip((e - 25) / 65, 0, 1)
    enc = (img / (1 + img)) ** (1 / 2.2)
    enc += (np.random.default_rng(7).random(enc.shape[:2])[..., None] - 0.5) / 255
    cv2.imwrite(os.path.join(OUT, "sky_evening.webp"), (np.clip(enc, 0, 1) * 255 + 0.5).astype(np.uint8)[:, :, ::-1], [cv2.IMWRITE_WEBP_QUALITY, 98])
    print(f"sky: source sun elevation {sun_elev:.2f} deg")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for key, (asset, size) in SURFACES.items():
        surface(key, asset, size)
    sky()
