import { describe, expect, it } from 'vitest';
import { CarInput, PorschePhysics } from '../src/game/PorschePhysics';
import { TrackSpline } from '../src/game/TrackSpline';
import { bigCircleTrack } from './helpers/syntheticTrack';

const DT = 1 / 120;
const IDLE: CarInput = { throttle: 0, brake: 0, steer: 0, handbrake: false, isAnalog: false, inputSource: 'keyboard' };

/** Largest distance any body corner has past the barrier line (0 when all corners are inside). */
function worstCornerIntrusion(car: PorschePhysics, track: TrackSpline): number {
  const fwd = car.getForwardVector();
  const right = car.getRightVector();
  let worst = 0;
  for (const along of [-2.28, 2.28]) {
    for (const across of [-0.925, 0.925]) {
      const p = car.simPos.clone().addScaledVector(fwd, along).addScaledVector(right, across);
      const lat = Math.abs(track.projectPoint(p, 0).lateralOffset);
      worst = Math.max(worst, lat - track.halfWidth);
    }
  }
  return worst;
}

describe('barrier footprint', () => {
  it('keeps a sideways car body inside the barrier, not just its centre', () => {
    const track = bigCircleTrack();
    for (const side of [1, -1]) {
      for (const yaw of [0.6, -0.6]) {
        const car = new PorschePhysics(track);
        // Centre right at the usable limit, nose turned 34 degrees: the rear corner pokes through the wall.
        car.setPose(0, side * 4.98, yaw, 0);
        for (let i = 0; i < 240; i++) car.step(DT, IDLE, true);
        expect(worstCornerIntrusion(car, track)).toBeLessThanOrEqual(1e-3);
      }
    }
  });

  it('regression guard: a sideways car driving into the wall stays inside', () => {
    const track = bigCircleTrack();
    const car = new PorschePhysics(track);
    car.setPose(0, 4.5, 0.5, 14);
    for (let i = 0; i < 600; i++) car.step(DT, { ...IDLE, throttle: 0.6 }, true);
    expect(worstCornerIntrusion(car, track)).toBeLessThanOrEqual(1e-3);
  });

  it('an aligned car running at the usable limit is not pushed by the footprint check', () => {
    const track = bigCircleTrack();
    const car = new PorschePhysics(track);
    car.setPose(0, 4.98, 0, 0);
    const before = car.simPos.clone();
    car.step(DT, IDLE, true);
    expect(car.simPos.distanceTo(before)).toBeLessThan(1e-6);
  });
});
