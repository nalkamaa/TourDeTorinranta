import * as THREE from 'three';

export interface TrackPointMeta {
  pos: [number, number, number];
  tang: [number, number, number];
  right: [number, number, number];
  s: number;
  curv: number;
}

export interface LandmarkMeta {
  name: string;
  sub: string;
  pos: [number, number, number];
  radius: number;
  trackIdx?: number;
  trackS?: number;
}

export interface PropInstanceMeta {
  pos: [number, number, number];
  yaw: number;
  scale: number;
  /** Tree species (see Vegetation.ts); left to chance when missing. */
  kind?: number;
  /** Paint colour of a parked car. */
  tone?: number;
}

export interface TrackMeta {
  name: string;
  totalLength: number;
  halfWidth: number;
  points: TrackPointMeta[];
  landmarks: LandmarkMeta[];
  props: {
    trees: PropInstanceMeta[];
    lamps: PropInstanceMeta[];
    bollards: PropInstanceMeta[];
    /** Street life (see blender/street_life.py). */
    people?: PropInstanceMeta[];
    cars?: PropInstanceMeta[];
    stalls?: PropInstanceMeta[];
    boats?: PropInstanceMeta[];
    benches?: PropInstanceMeta[];
    banners?: PropInstanceMeta[];
    bays?: PropInstanceMeta[];
    clutter?: PropInstanceMeta[];
  };
}

export interface TrackSample {
  index: number;
  s: number;
  center: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  elevation: number;
  lateralOffset: number;
  curvature: number;
  aheadCurvature: number;
}

export interface UpcomingCorner {
  distanceM: number;
  curvature: number; // + left, - right
  radiusM: number;
  recommendedSpeedKmh: number;
  severity: 'none' | 'gentle' | 'medium' | 'sharp';
}

export class TrackSpline {
  readonly meta: TrackMeta;
  readonly points: THREE.Vector3[];
  readonly tangents: THREE.Vector3[];
  readonly rights: THREE.Vector3[];
  readonly distances: number[];
  readonly curvatures: number[];
  readonly totalLength: number;
  readonly halfWidth: number;
  readonly count: number;

  constructor(meta: TrackMeta) {
    this.meta = meta;
    this.totalLength = meta.totalLength;
    this.halfWidth = meta.halfWidth;
    this.count = meta.points.length;

    this.points = meta.points.map((p) => new THREE.Vector3(...p.pos));
    this.tangents = meta.points.map((p) => new THREE.Vector3(...p.tang).normalize());
    this.rights = meta.points.map((p) => new THREE.Vector3(...p.right).normalize());
    this.distances = meta.points.map((p) => p.s);
    this.curvatures = meta.points.map((p) => p.curv);
  }

  static async load(url = './track_meta.json'): Promise<TrackSpline> {
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Failed to load ${url}: ${res.status}`);
    }
    const meta = (await res.json()) as TrackMeta;
    return new TrackSpline(meta);
  }

  /**
   * The same circuit driven the other way round. The start/finish point stays put (index 0), the
   * order of the points is mirrored, tangents, right vectors and curvature flip sign, and the track
   * distance runs backwards from the line. Geometry, props and landmarks are unchanged.
   */
  reversed(): TrackSpline {
    const src = this.meta.points;
    const n = src.length;
    const L = this.totalLength;
    const srcIdx = (k: number) => (k === 0 ? 0 : n - k); // reversed index k -> source index
    const neg = (v: [number, number, number]): [number, number, number] => [-v[0], -v[1], -v[2]];

    const points: TrackPointMeta[] = [];
    for (let k = 0; k < n; k++) {
      const p = src[srcIdx(k)];
      points.push({
        pos: p.pos,
        tang: neg(p.tang),
        right: neg(p.right),
        s: (L - p.s) % L,
        curv: -p.curv,
      });
    }

    const landmarks: LandmarkMeta[] = this.meta.landmarks.map((lm) => {
      if (lm.trackIdx === undefined) return { ...lm };
      const j = lm.trackIdx % n;
      return {
        ...lm,
        trackIdx: j === 0 ? 0 : n - j,
        trackS: lm.trackS === undefined ? undefined : (L - lm.trackS) % L,
      };
    });

    return new TrackSpline({
      ...this.meta,
      name: `${this.meta.name} (reverse)`,
      points,
      landmarks,
    });
  }

  /**
   * Project a world position onto the closed track centerline.
   * Uses a local search window around `hintIndex` when provided, falling back to full scan.
   */
  projectPoint(pos: THREE.Vector3, hintIndex?: number): TrackSample {
    let bestIdx = 0;
    let bestDistSq = Infinity;

    if (hintIndex !== undefined && hintIndex >= 0 && hintIndex < this.count) {
      const windowRadius = 26;
      for (let offset = -windowRadius; offset <= windowRadius; offset++) {
        const idx = (hintIndex + offset + this.count) % this.count;
        const p = this.points[idx];
        const dx = pos.x - p.x;
        const dz = pos.z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = idx;
        }
      }
    }

    // Fallback global scan if far from hint (e.g. initialization or reset)
    if (bestDistSq > 45 * 45) {
      bestDistSq = Infinity;
      for (let i = 0; i < this.count; i++) {
        const p = this.points[i];
        const dx = pos.x - p.x;
        const dz = pos.z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = i;
        }
      }
    }

    // Sub-segment linear interpolation between bestIdx and adjacent neighbors
    const prevIdx = (bestIdx - 1 + this.count) % this.count;
    const nextIdx = (bestIdx + 1) % this.count;

    const segPrev = this.evalSegment(prevIdx, bestIdx, pos);
    const segNext = this.evalSegment(bestIdx, nextIdx, pos);
    const chosen = segPrev.distSq < segNext.distSq ? segPrev : segNext;

    // Look ahead ~20-130m for peak signed curvature
    let aheadCurv = 0;
    for (let k = 4; k <= 30; k++) {
      const c = this.curvatures[(bestIdx + k) % this.count];
      if (Math.abs(c) > Math.abs(aheadCurv)) {
        aheadCurv = c;
      }
    }

    return {
      index: bestIdx,
      s: chosen.s,
      center: chosen.center,
      tangent: chosen.tangent,
      right: chosen.right,
      elevation: chosen.center.y,
      lateralOffset: chosen.lateralOffset,
      curvature: this.curvatures[bestIdx],
      aheadCurvature: aheadCurv,
    };
  }

  /**
   * Scan ahead along the spline to identify the next significant corner,
   * its distance, peak curvature, and safe target apex speed.
   */
  getUpcomingCorner(fromIndex: number, maxLookaheadM = 175): UpcomingCorner {
    const startIdx = ((fromIndex % this.count) + this.count) % this.count;
    const curCurv = this.curvatures[startIdx];
    const inCurrentCorner = Math.abs(curCurv) >= 0.025;
    const curSign = Math.sign(curCurv);

    let dist = 0;
    let exitedCurrent = !inCurrentCorner;
    let foundEntryDist = -1;
    let peakCurv = 0;
    let peakSign = 0;
    let peakDist = 0;

    // Walk point-by-point along the spline up to maxLookaheadM
    for (let step = 1; step < this.count; step++) {
      const prev = (startIdx + step - 1) % this.count;
      const idx = (startIdx + step) % this.count;
      const ds = this.segmentArcLength(prev, idx);
      dist += ds;
      if (dist > maxLookaheadM && foundEntryDist < 0) {
        break;
      }

      const c = this.curvatures[idx];
      const absC = Math.abs(c);

      if (!exitedCurrent) {
        // Stay in current corner only while curvature stays same-sign and is still rising or very close
        if (absC < 0.018 || Math.sign(c) !== curSign) {
          exitedCurrent = true;
        } else if (dist <= 18 && absC >= Math.abs(curCurv) * 0.92) {
          // Still approaching peak of current corner — treat it as active
          foundEntryDist = 0;
          peakCurv = c;
          peakSign = Math.sign(c);
          peakDist = dist;
          exitedCurrent = true;
          continue;
        } else {
          // Already exiting current corner; skip straight to the next turn
          continue;
        }
      }

      if (foundEntryDist < 0) {
        if (absC >= 0.024) {
          foundEntryDist = Math.max(0, dist - ds * 0.5);
          peakCurv = c;
          peakSign = Math.sign(c);
          peakDist = dist;
        }
      } else {
        // Gather the peak curvature of this corner cluster (within ~35m of entry, same direction)
        if (absC >= 0.014 && Math.sign(c) === peakSign && dist - foundEntryDist <= 38) {
          if (absC > Math.abs(peakCurv)) {
            peakCurv = c;
            peakDist = dist;
          }
        } else {
          // Finished scanning this first upcoming corner
          // Ignore tiny 4m kinks (e.g. R>28m with very short arc) if a sharp corner follows shortly
          if (Math.abs(peakCurv) < 0.038 && dist < maxLookaheadM) {
            foundEntryDist = -1;
            peakCurv = 0;
            peakSign = 0;
            continue;
          }
          break;
        }
      }
    }

    if (foundEntryDist < 0 || Math.abs(peakCurv) < 0.024) {
      return {
        distanceM: maxLookaheadM,
        curvature: 0,
        radiusM: 999,
        recommendedSpeedKmh: 240,
        severity: 'none',
      };
    }

    const absPeak = Math.abs(peakCurv);
    const radiusM = 1 / absPeak;
    // Safe street-circuit corner speed assuming ~1.85g practical racing-line grip
    const safeSpeedMs = Math.sqrt(1.85 * 9.81 * radiusM);
    const recommendedSpeedKmh = Math.round(THREE.MathUtils.clamp(safeSpeedMs * 3.6, 52, 160));
    const severity: UpcomingCorner['severity'] =
      absPeak >= 0.045 ? 'sharp' : absPeak >= 0.030 ? 'medium' : 'gentle';

    return {
      distanceM: Math.max(0, Math.min(foundEntryDist, peakDist)),
      curvature: peakCurv,
      radiusM,
      recommendedSpeedKmh,
      severity,
    };
  }

  private segmentArcLength(i0: number, i1: number): number {
    const s0 = this.distances[i0];
    const s1 = this.distances[i1];
    return s1 >= s0 ? s1 - s0 : this.totalLength - s0 + s1;
  }

  private evalSegment(i0: number, i1: number, pos: THREE.Vector3) {
    const a = this.points[i0];
    const b = this.points[i1];
    const abx = b.x - a.x;
    const abz = b.z - a.z;
    const lenSq = Math.max(1e-6, abx * abx + abz * abz);
    const apx = pos.x - a.x;
    const apz = pos.z - a.z;
    const t = Math.max(0, Math.min(1, (apx * abx + apz * abz) / lenSq));

    const cx = a.x + abx * t;
    const cy = a.y + (b.y - a.y) * t;
    const cz = a.z + abz * t;

    const dx = pos.x - cx;
    const dz = pos.z - cz;
    const distSq = dx * dx + dz * dz;

    const tang = this.tangents[i0].clone().lerp(this.tangents[i1], t).normalize();
    const right = this.rights[i0].clone().lerp(this.rights[i1], t).normalize();
    const lateralOffset = dx * right.x + dz * right.z;

    const s0 = this.distances[i0];
    let s1 = this.distances[i1];
    if (s1 < s0) s1 += this.totalLength;
    const s = (s0 + (s1 - s0) * t) % this.totalLength;

    return {
      center: new THREE.Vector3(cx, cy, cz),
      tangent: tang,
      right,
      lateralOffset,
      s,
      distSq,
    };
  }
}

export class LapTracker {
  readonly totalLaps = 3;
  currentLap = 1;
  lapTime = 0;
  bestLap: number | null = null;
  lastLap: number | null = null;
  finished = false;

  private sectorFlags = 0; // 4 bits for 4 track quarters
  private prevS = 0;
  private activeLandmarkName = '';
  private landmarkCooldown = 0;

  reset(initialS = 0): void {
    this.currentLap = 1;
    this.lapTime = 0;
    this.bestLap = null;
    this.lastLap = null;
    this.finished = false;
    this.sectorFlags = 1; // start in sector 0
    this.prevS = initialS;
    this.activeLandmarkName = '';
    this.landmarkCooldown = 0;
  }

  update(
    dt: number,
    s: number,
    totalLength: number,
    carPos: THREE.Vector3,
    landmarks: LandmarkMeta[],
    racingActive: boolean
  ): { newLapCompleted: boolean; landmarkHit: LandmarkMeta | null } {
    let newLapCompleted = false;
    let landmarkHit: LandmarkMeta | null = null;

    if (racingActive && !this.finished) {
      this.lapTime += dt;

      const sector = Math.min(3, Math.floor((s / totalLength) * 4));
      // Require visiting sectors roughly in order
      if (sector === 0) this.sectorFlags |= 1;
      else if (sector === 1 && (this.sectorFlags & 1)) this.sectorFlags |= 2;
      else if (sector === 2 && (this.sectorFlags & 2)) this.sectorFlags |= 4;
      else if (sector === 3 && (this.sectorFlags & 4)) this.sectorFlags |= 8;

      // Check Start/Finish forward crossing
      if (this.prevS > totalLength * 0.85 && s < totalLength * 0.15 && this.sectorFlags === 0b1111) {
        this.lastLap = this.lapTime;
        if (this.bestLap === null || this.lapTime < this.bestLap) {
          this.bestLap = this.lapTime;
        }
        newLapCompleted = true;
        if (this.currentLap >= this.totalLaps) {
          this.finished = true;
        } else {
          this.currentLap += 1;
          this.lapTime = 0;
          this.sectorFlags = 1;
        }
      }
      this.prevS = s;
    }

    if (this.landmarkCooldown > 0) {
      this.landmarkCooldown -= dt;
    }
    if (this.landmarkCooldown <= 0) {
      for (const lm of landmarks) {
        const dx = carPos.x - lm.pos[0];
        const dz = carPos.z - lm.pos[2];
        if (dx * dx + dz * dz < lm.radius * lm.radius) {
          if (this.activeLandmarkName !== lm.name) {
            this.activeLandmarkName = lm.name;
            this.landmarkCooldown = 4.0;
            landmarkHit = lm;
          }
          break;
        }
      }
    }

    return { newLapCompleted, landmarkHit };
  }
}
