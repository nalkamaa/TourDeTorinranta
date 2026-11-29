import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { loadOuluTrack } from './helpers/raceSim';

describe('TrackSpline.reversed: the same circuit driven the other way', () => {
  const fwd = loadOuluTrack();
  const rev = fwd.reversed();
  const n = fwd.count;
  // Reversed index k comes from source index (k === 0 ? 0 : n - k).
  const src = (k: number) => (k === 0 ? 0 : n - k);

  it('keeps the start/finish point, the point count and the lap length', () => {
    expect(rev.count).toBe(n);
    expect(rev.points[0].distanceTo(fwd.points[0])).toBeLessThan(1e-9);
    expect(rev.totalLength).toBeCloseTo(fwd.totalLength, 6);
    expect(rev.halfWidth).toBe(fwd.halfWidth);
  });

  it('mirrors the point order so the lap starts by heading the other way', () => {
    for (let k = 1; k < n; k++) {
      expect(rev.points[k].distanceTo(fwd.points[src(k)])).toBeLessThan(1e-9);
    }
  });

  it('flips tangents, right vectors and curvature sign', () => {
    for (let k = 0; k < n; k++) {
      const j = src(k);
      expect(rev.tangents[k].dot(fwd.tangents[j])).toBeCloseTo(-1, 6);
      expect(rev.rights[k].dot(fwd.rights[j])).toBeCloseTo(-1, 6);
      expect(rev.curvatures[k]).toBeCloseTo(-fwd.curvatures[j], 9);
    }
  });

  it('runs track distance upward from the line, one lap in total', () => {
    expect(rev.distances[0]).toBe(0);
    for (let k = 1; k < n; k++) {
      expect(rev.distances[k]).toBeGreaterThan(rev.distances[k - 1]);
    }
    expect(rev.distances[n - 1]).toBeLessThan(rev.totalLength);
    // The first reversed step is the old closing segment, about 4 m.
    expect(rev.distances[1]).toBeCloseTo(fwd.totalLength - fwd.distances[n - 1], 6);
  });

  it('projects a car on the forward line to the mirrored distance', () => {
    for (const j of [10, 120, 300, 455]) {
      const sample = rev.projectPoint(fwd.points[j].clone());
      const expected = (fwd.totalLength - fwd.distances[j]) % fwd.totalLength;
      const diff = Math.abs(sample.s - expected);
      expect(Math.min(diff, fwd.totalLength - diff)).toBeLessThan(3);
      expect(Math.abs(sample.lateralOffset)).toBeLessThan(0.5);
    }
  });

  it('remaps landmark indices to the same spots on the circuit', () => {
    const lms = rev.meta.landmarks.filter((lm) => lm.trackIdx !== undefined);
    expect(lms.length).toBeGreaterThan(0);
    for (const lm of lms) {
      const origLm = fwd.meta.landmarks.find((o) => o.name === lm.name)!;
      const p = new THREE.Vector3(...origLm.pos);
      expect(rev.points[lm.trackIdx!].distanceTo(fwd.points[origLm.trackIdx!])).toBeLessThan(1e-9);
      expect(rev.points[lm.trackIdx!].distanceTo(p)).toBeLessThan(fwd.points[origLm.trackIdx!].distanceTo(p) + 1e-6);
    }
  });
});
