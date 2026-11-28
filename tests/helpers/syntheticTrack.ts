import { TrackMeta, TrackPointMeta, TrackSpline } from '../../src/game/TrackSpline';

type Vec2 = [number, number]; // (x, z)

/**
 * Build a closed TrackSpline from a dense polyline of (x, z) points.
 * Conventions match track_meta.json: right = (-tz, 0, tx); curvature + = left turn.
 */
export function trackFromPolyline(pts: Vec2[], halfWidth = 6): TrackSpline {
  const n = pts.length;
  const tangs: Vec2[] = pts.map((_, i) => {
    const a = pts[(i - 1 + n) % n];
    const b = pts[(i + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    return [dx / len, dz / len];
  });

  let s = 0;
  const points: TrackPointMeta[] = pts.map((p, i) => {
    if (i > 0) s += Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]);
    const [tx, tz] = tangs[i];
    const tPrev = tangs[(i - 1 + n) % n];
    const tNext = tangs[(i + 1) % n];
    const dsPrev = Math.hypot(p[0] - pts[(i - 1 + n) % n][0], p[1] - pts[(i - 1 + n) % n][1]);
    const dsNext = Math.hypot(pts[(i + 1) % n][0] - p[0], pts[(i + 1) % n][1] - p[1]);
    // Signed heading change; left = -right = (tz, -tx)
    const dtx = tNext[0] - tPrev[0];
    const dtz = tNext[1] - tPrev[1];
    const curv = (dtx * tz + dtz * -tx) / Math.max(dsPrev + dsNext, 1e-6);
    return {
      pos: [p[0], 0, p[1]],
      tang: [tx, 0, tz],
      right: [-tz, 0, tx],
      s,
      curv,
    };
  });
  const last = pts[n - 1];
  const totalLength = s + Math.hypot(pts[0][0] - last[0], pts[0][1] - last[1]);

  const meta: TrackMeta = {
    name: 'synthetic',
    totalLength,
    halfWidth,
    points,
    landmarks: [],
    props: { trees: [], lamps: [], bollards: [] },
  };
  return new TrackSpline(meta);
}

/** Huge near-straight circle (R = 1500 m): no corner assist ever triggers. */
export function bigCircleTrack(radius = 1500, spacing = 4): TrackSpline {
  const count = Math.round((2 * Math.PI * radius) / spacing);
  const pts: Vec2[] = [];
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2;
    pts.push([radius * Math.cos(a), radius * Math.sin(a)]);
  }
  return trackFromPolyline(pts);
}

/**
 * Stadium: two long straights joined by tight hairpins (R = 16 m -> curvature 0.0625, "sharp").
 * Index 0 is the start of the first straight.
 */
export function stadiumTrack(straightM = 400, radius = 16, spacing = 2): TrackSpline {
  const pts: Vec2[] = [];
  const nStraight = Math.round(straightM / spacing);
  const nArc = Math.round((Math.PI * radius) / spacing);
  // Straight 1: (0, 0) -> (straightM, 0)
  for (let i = 0; i < nStraight; i++) pts.push([(i / nStraight) * straightM, 0]);
  // Hairpin 1 around (straightM, radius)
  for (let i = 0; i < nArc; i++) {
    const a = -Math.PI / 2 + (i / nArc) * Math.PI;
    pts.push([straightM + radius * Math.cos(a), radius + radius * Math.sin(a)]);
  }
  // Straight 2: (straightM, 2r) -> (0, 2r)
  for (let i = 0; i < nStraight; i++) pts.push([straightM - (i / nStraight) * straightM, 2 * radius]);
  // Hairpin 2 around (0, radius)
  for (let i = 0; i < nArc; i++) {
    const a = Math.PI / 2 + (i / nArc) * Math.PI;
    pts.push([radius * Math.cos(a), radius + radius * Math.sin(a)]);
  }
  return trackFromPolyline(pts);
}
