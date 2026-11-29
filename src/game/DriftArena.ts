import type { PropInstanceMeta, TrackMeta, TrackPointMeta } from './TrackSpline';

/**
 * Drift Academy course: a 440 m gymkhana loop on a harbour pad built out over the sea, south-west of
 * Kauppatori. The layout is defined like a turtle drawing (straights and arcs) so every corner has an
 * exact radius, and two straights are solved so the loop closes perfectly.
 *
 * Conventions match track_meta.json: right = (-tz, 0, tx), curvature + = left turn.
 */

export const ARENA_HALF_WIDTH = 9;
/** Asphalt height of the pad (just above the quay promenade, well clear of the sea at y = 0). */
export const ARENA_PAD_Y = 1.6;

type Straight = { kind: 'straight'; len: number | 'solveA' | 'solveB' };
type Arc = { kind: 'arc'; radius: number; deg: number; zone?: number }; // deg + = left
type Segment = Straight | Arc;

export interface DriftZone {
  id: number;
  name: string;
  /** Short name for HUD chips. */
  short: string;
  sStart: number;
  sEnd: number;
  /** Turn direction(s) through the zone, for the HUD arrow. */
  dir: 'left' | 'right' | 'mixed';
}

export type ClipKind = 'outer' | 'inner';

export interface ClipPoint {
  id: number;
  zone: number;
  kind: ClipKind;
  s: number;
  lateral: number;
  x: number;
  z: number;
}

export interface DriftArenaLayout {
  meta: TrackMeta;
  zones: DriftZone[];
  clips: ClipPoint[];
  /** World transform used for the pad, props and minimap. */
  origin: { x: number; z: number };
  headingRad: number;
  /** Local-frame bounding box of the centerline (metres). */
  localBounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  /** Floodlight masts (head positions follow the street-lamp convention used by NightLights). */
  lamps: PropInstanceMeta[];
}

const ZONE_NAMES: Array<{ name: string; short: string; dir: DriftZone['dir'] }> = [
  { name: 'Harbour Sweeper', short: 'Sweeper', dir: 'right' },
  { name: 'Pier Flick', short: 'Flick', dir: 'left' },
  { name: 'Lighthouse Hairpin', short: 'Hairpin', dir: 'right' },
  { name: 'Container Esses', short: 'Esses', dir: 'mixed' },
  { name: 'Ferry Double-Apex', short: 'Double Apex', dir: 'right' },
];

// Start straight runs east in the local frame; the course closes clockwise (net -360 deg).
const SEGMENTS: Segment[] = [
  { kind: 'straight', len: 88 },
  { kind: 'arc', radius: 30, deg: -120, zone: 0 },
  { kind: 'straight', len: 'solveA' },
  { kind: 'arc', radius: 26, deg: 60, zone: 1 },
  { kind: 'arc', radius: 16, deg: -150, zone: 2 },
  { kind: 'straight', len: 22 },
  { kind: 'arc', radius: 24, deg: 65, zone: 3 },
  { kind: 'arc', radius: 24, deg: -65, zone: 3 },
  { kind: 'straight', len: 'solveB' },
  { kind: 'arc', radius: 30, deg: -90, zone: 4 },
  { kind: 'straight', len: 14 },
  { kind: 'arc', radius: 30, deg: -60, zone: 4 },
];

/** Where the timing line (s = 0) sits along the start straight. */
const START_OFFSET_M = 24;
const SPACING_M = 2;

// The pad sits in open water south-west of Kauppatori, start straight parallel to the shore.
const ORIGIN = { x: -585, z: 205 };
const HEADING_RAD = (124 * Math.PI) / 180;

interface Pose {
  x: number;
  z: number;
  h: number; // heading: direction (cos h, sin h) in local x/z; a right turn increases h
}

function straightLength(seg: Straight, a: number, b: number): number {
  return seg.len === 'solveA' ? a : seg.len === 'solveB' ? b : seg.len;
}

function walkEnd(a: number, b: number): Pose {
  const p: Pose = { x: 0, z: 0, h: 0 };
  for (const seg of SEGMENTS) {
    if (seg.kind === 'straight') {
      const len = straightLength(seg, a, b);
      p.x += Math.cos(p.h) * len;
      p.z += Math.sin(p.h) * len;
    } else {
      const dh = -(seg.deg * Math.PI) / 180;
      const sg = Math.sign(dh);
      const cx = p.x - Math.sin(p.h) * seg.radius * sg;
      const cz = p.z + Math.cos(p.h) * seg.radius * sg;
      p.h += dh;
      p.x = cx + Math.sin(p.h) * seg.radius * sg;
      p.z = cz - Math.cos(p.h) * seg.radius * sg;
    }
  }
  return p;
}

/** Solve the two free straights so the loop closes (the end position is linear in both lengths). */
function solveClosure(): { a: number; b: number } {
  const p0 = walkEnd(0, 0);
  const pa = walkEnd(1, 0);
  const pb = walkEnd(0, 1);
  const m00 = pa.x - p0.x;
  const m01 = pb.x - p0.x;
  const m10 = pa.z - p0.z;
  const m11 = pb.z - p0.z;
  const det = m00 * m11 - m01 * m10;
  return {
    a: (-p0.x * m11 + p0.z * m01) / det,
    b: (-m00 * p0.z + m10 * p0.x) / det,
  };
}

interface Sample {
  x: number;
  z: number;
  tx: number;
  tz: number;
  curv: number;
  zone: number;
  s: number;
}

function sampleCenterline(): Sample[] {
  const { a, b } = solveClosure();
  const out: Sample[] = [];
  const p: Pose = { x: 0, z: 0, h: 0 };
  let s = 0;
  for (const seg of SEGMENTS) {
    if (seg.kind === 'straight') {
      const len = straightLength(seg, a, b);
      const n = Math.max(1, Math.round(len / SPACING_M));
      for (let i = 0; i < n; i++) {
        const d = (len * i) / n;
        out.push({ x: p.x + Math.cos(p.h) * d, z: p.z + Math.sin(p.h) * d, tx: Math.cos(p.h), tz: Math.sin(p.h), curv: 0, zone: -1, s: s + d });
      }
      p.x += Math.cos(p.h) * len;
      p.z += Math.sin(p.h) * len;
      s += len;
    } else {
      const dh = -(seg.deg * Math.PI) / 180;
      const sg = Math.sign(dh);
      const len = Math.abs(dh) * seg.radius;
      const n = Math.max(2, Math.round(len / SPACING_M));
      const cx = p.x - Math.sin(p.h) * seg.radius * sg;
      const cz = p.z + Math.cos(p.h) * seg.radius * sg;
      for (let i = 0; i < n; i++) {
        const h = p.h + (dh * i) / n;
        out.push({
          x: cx + Math.sin(h) * seg.radius * sg,
          z: cz - Math.cos(h) * seg.radius * sg,
          tx: Math.cos(h),
          tz: Math.sin(h),
          curv: Math.sign(seg.deg) / seg.radius,
          zone: seg.zone ?? -1,
          s: s + (len * i) / n,
        });
      }
      p.h += dh;
      p.x = cx + Math.sin(p.h) * seg.radius * sg;
      p.z = cz - Math.cos(p.h) * seg.radius * sg;
      s += len;
    }
  }
  // Re-base so s = 0 is the timing line part-way down the start straight.
  const total = s;
  let startIdx = 0;
  while (out[startIdx].s < START_OFFSET_M) startIdx++;
  const rotated = [...out.slice(startIdx), ...out.slice(0, startIdx)];
  const s0 = rotated[0].s;
  for (const q of rotated) q.s = (q.s - s0 + total) % total;
  return rotated;
}

/** Local layout frame -> world. */
export function arenaToWorld(lx: number, lz: number): { x: number; z: number } {
  const c = Math.cos(HEADING_RAD);
  const sn = Math.sin(HEADING_RAD);
  return { x: ORIGIN.x + lx * c - lz * sn, z: ORIGIN.z + lx * sn + lz * c };
}

/** Inverse of arenaToWorld. */
export function worldToArena(x: number, z: number): { x: number; z: number } {
  const c = Math.cos(HEADING_RAD);
  const sn = Math.sin(HEADING_RAD);
  const dx = x - ORIGIN.x;
  const dz = z - ORIGIN.z;
  return { x: dx * c + dz * sn, z: -dx * sn + dz * c };
}

/** Where the causeway meets the quay: just past the nearest harbour bollard of the street circuit. */
export const CAUSEWAY_QUAY = { x: -399, z: 70 };

function rotateDir(tx: number, tz: number): [number, number] {
  const c = Math.cos(HEADING_RAD);
  const sn = Math.sin(HEADING_RAD);
  return [tx * c - tz * sn, tx * sn + tz * c];
}

let cached: DriftArenaLayout | null = null;

/** Build (once) the Drift Academy course: TrackMeta for the physics, scoring zones and clipping points. */
export function buildDriftArena(): DriftArenaLayout {
  if (cached) return cached;
  const samples = sampleCenterline();
  const n = samples.length;
  const lastS = samples[n - 1].s;
  const last = samples[n - 1];
  const totalLength = lastS + Math.hypot(samples[0].x - last.x, samples[0].z - last.z);

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const points: TrackPointMeta[] = samples.map((q) => {
    minX = Math.min(minX, q.x);
    maxX = Math.max(maxX, q.x);
    minZ = Math.min(minZ, q.z);
    maxZ = Math.max(maxZ, q.z);
    const w = arenaToWorld(q.x, q.z);
    const [tx, tz] = rotateDir(q.tx, q.tz);
    return { pos: [w.x, ARENA_PAD_Y, w.z], tang: [tx, 0, tz], right: [-tz, 0, tx], s: q.s, curv: q.curv };
  });

  // Zones: contiguous runs of samples tagged with the same zone id.
  const zones: DriftZone[] = ZONE_NAMES.map((z, id) => ({ id, ...z, sStart: Infinity, sEnd: -Infinity }));
  samples.forEach((q, i) => {
    if (q.zone < 0) return;
    const zone = zones[q.zone];
    const next = i + 1 < n ? samples[i + 1].s : totalLength;
    zone.sStart = Math.min(zone.sStart, q.s);
    zone.sEnd = Math.max(zone.sEnd, next);
  });

  // Clipping points: outer clips where the rear should swing close to the wall, inner clips at apexes.
  const clipDefs: Array<{ zone: number; at: number; kind: ClipKind }> = [
    { zone: 0, at: 0.3, kind: 'inner' },
    { zone: 0, at: 0.72, kind: 'outer' },
    { zone: 1, at: 0.55, kind: 'outer' },
    { zone: 2, at: 0.5, kind: 'inner' },
    { zone: 2, at: 0.8, kind: 'outer' },
    { zone: 3, at: 0.27, kind: 'outer' },
    { zone: 3, at: 0.76, kind: 'outer' },
    { zone: 4, at: 0.3, kind: 'outer' },
    { zone: 4, at: 0.86, kind: 'outer' },
  ];
  const clips: ClipPoint[] = clipDefs.map((d, id) => {
    const zone = zones[d.zone];
    const s = zone.sStart + (zone.sEnd - zone.sStart) * d.at;
    let idx = 0;
    while (idx < n - 1 && samples[idx + 1].s <= s) idx++;
    const p = points[idx];
    const turnLeft = samples[idx].curv > 0;
    // Outside of a left turn is the right-hand side (+lateral).
    const outsideSign = turnLeft ? 1 : -1;
    const lateral = (d.kind === 'outer' ? outsideSign : -outsideSign) * (ARENA_HALF_WIDTH - 2.2);
    return {
      id,
      zone: d.zone,
      kind: d.kind,
      s: p.s,
      lateral,
      x: p.pos[0] + p.right[0] * lateral,
      z: p.pos[2] + p.right[2] * lateral,
    };
  });

  // Floodlight masts around the pad perimeter (local frame), facing the course centre.
  const lampLocal: Array<[number, number]> = [
    [-50, -24], [40, -24], [130, -10], [140, 70], [96, 122], [20, 116], [-52, 60], [52, 40],
  ];
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
  const lamps: PropInstanceMeta[] = lampLocal.map(([lx, lz]) => {
    const w = arenaToWorld(lx, lz);
    const c = arenaToWorld(cx, cz);
    // Lamp head sits `forward` along +yaw (x: cos yaw, z: -sin yaw); aim it toward the course.
    const yaw = Math.atan2(-(c.z - w.z), c.x - w.x);
    return { pos: [w.x, ARENA_PAD_Y, w.z], yaw, scale: 1.7 };
  });

  const meta: TrackMeta = {
    name: 'Oulu Drift Academy',
    totalLength,
    halfWidth: ARENA_HALF_WIDTH,
    points,
    landmarks: [],
    props: { trees: [], lamps, bollards: [] },
  };
  cached = {
    meta,
    zones,
    clips,
    origin: { ...ORIGIN },
    headingRad: HEADING_RAD,
    localBounds: { minX, maxX, minZ, maxZ },
    lamps,
  };
  return cached;
}
