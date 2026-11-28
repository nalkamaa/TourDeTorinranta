import { describe, expect, it } from 'vitest';
import { CarInput, CarTelemetry, HandlingMode, PorschePhysics } from '../src/game/PorschePhysics';
import { TrackSpline } from '../src/game/TrackSpline';
import { bigCircleTrack, stadiumTrack } from './helpers/syntheticTrack';

const DT = 1 / 120;

function input(partial: Partial<CarInput> = {}): CarInput {
  return { throttle: 0, brake: 0, steer: 0, handbrake: false, isAnalog: false, inputSource: 'keyboard', ...partial };
}

function makeCar(track: TrackSpline, mode: HandlingMode): PorschePhysics {
  const car = new PorschePhysics(track);
  car.setHandlingMode(mode);
  return car;
}

/** Run the sim for `seconds`, calling `onStep` after every fixed step. */
function drive(
  car: PorschePhysics,
  seconds: number,
  inp: CarInput,
  onStep?: (t: CarTelemetry, time: number) => void
): CarTelemetry {
  let t = car.step(0, inp, true);
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) {
    t = car.step(DT, inp, true);
    onStep?.(t, (i + 1) * DT);
  }
  return t;
}

/** Signed forward speed (m/s) along the car's heading. */
function forwardSpeed(car: PorschePhysics): number {
  const f = car.getForwardVector();
  return car.velocity.x * f.x + car.velocity.z * f.z;
}

describe('PorschePhysics: handling modes', () => {
  it('defaults to Easy (Kids) and cycles easy -> sport -> track -> easy', () => {
    const car = new PorschePhysics(bigCircleTrack());
    expect(car.handlingMode).toBe('easy');
    expect(car.getHandlingLabel()).toBe('Easy (Kids)');
    expect(car.toggleHandlingMode()).toBe('sport');
    expect(car.toggleHandlingMode()).toBe('track');
    expect(car.toggleHandlingMode()).toBe('easy');
  });
});

describe('PorschePhysics: top speed', () => {
  const track = bigCircleTrack();

  it('Easy mode never exceeds ~146 km/h (40.5 m/s) at full throttle', () => {
    const car = makeCar(track, 'easy');
    car.setPose(0, 0, 0, 0);
    let peak = 0;
    const last = drive(car, 60, input({ throttle: 1 }), (t) => {
      peak = Math.max(peak, t.speedKmh);
    });
    expect(peak).toBeLessThanOrEqual(40.5 * 3.6 + 1e-6);
    // It should actually get close to the cap, not just be slow
    expect(last.speedKmh).toBeGreaterThan(130);
  });

  it('GT3 Sport is not limited by the Easy cap', () => {
    const car = makeCar(track, 'sport');
    car.setPose(0, 0, 0, 0);
    let peak = 0;
    drive(car, 60, input({ throttle: 1 }), (t) => {
      peak = Math.max(peak, t.speedKmh);
    });
    expect(peak).toBeGreaterThan(150);
    expect(peak).toBeLessThanOrEqual(65.5 * 3.6 + 1e-6);
  });
});

describe('PorschePhysics: Easy-mode lane keeping', () => {
  const track = bigCircleTrack();

  it('steers right (negative angle) when the nose points left of the track', () => {
    const car = makeCar(track, 'easy');
    car.setPose(10, 0, +0.12, 20);
    const t = drive(car, 0.15, input({ throttle: 0.3 }));
    expect(t.steerAngleDeg).toBeLessThan(-0.5);
  });

  it('steers left (positive angle) when the nose points right of the track', () => {
    const car = makeCar(track, 'easy');
    car.setPose(10, 0, -0.12, 20);
    const t = drive(car, 0.15, input({ throttle: 0.3 }));
    expect(t.steerAngleDeg).toBeGreaterThan(0.5);
  });

  it('pushes away from the right barrier back toward the centre', () => {
    const car = makeCar(track, 'easy');
    car.setPose(10, car.maxLateralOffset * 0.9, 0, 20);
    const t = drive(car, 0.15, input({ throttle: 0.3 }));
    expect(t.steerAngleDeg).toBeGreaterThan(0.5);
  });

  it('pushes away from the left barrier back toward the centre', () => {
    const car = makeCar(track, 'easy');
    car.setPose(10, -car.maxLateralOffset * 0.9, 0, 20);
    const t = drive(car, 0.15, input({ throttle: 0.3 }));
    expect(t.steerAngleDeg).toBeLessThan(-0.5);
  });

  it('gives no guidance in GT3 Sport', () => {
    const car = makeCar(track, 'sport');
    car.setPose(10, 0, +0.12, 20);
    const t = drive(car, 0.15, input({ throttle: 0.3 }));
    expect(Math.abs(t.steerAngleDeg)).toBeLessThan(0.1);
  });
});

describe('PorschePhysics: Easy-mode corner auto-brake', () => {
  const track = stadiumTrack(400, 16);
  const corner = track.getUpcomingCorner(0, 500);

  it('synthetic hairpin is detected as a sharp corner', () => {
    expect(corner.severity).toBe('sharp');
  });

  it('auto-brakes before a sharp corner with no brake input', () => {
    const car = makeCar(track, 'easy');
    // ~80 m before the hairpin at 38 m/s, full throttle, hands off
    car.setPose(160, 0, 0, 38);
    let autoBraked = false;
    let minSpeed = Infinity;
    drive(car, 2.2, input({ throttle: 1 }), (t) => {
      if (t.braking) autoBraked = true;
      minSpeed = Math.min(minSpeed, t.speedKmh);
    });
    expect(autoBraked).toBe(true);
    expect(minSpeed).toBeLessThan(38 * 3.6 - 30);
    // Never brakes below 85% of the recommended corner speed
    expect(minSpeed).toBeGreaterThan(corner.recommendedSpeedKmh * 0.85 - 3);
  });

  it('does not auto-brake in GT3 Sport', () => {
    const car = makeCar(track, 'sport');
    car.setPose(160, 0, 0, 38);
    let braked = false;
    drive(car, 1.0, input({ throttle: 1 }), (t) => {
      if (t.braking) braked = true;
    });
    expect(braked).toBe(false);
  });

  it('does not auto-brake on a long straight with no corner ahead', () => {
    const car = makeCar(bigCircleTrack(), 'easy');
    car.setPose(0, 0, 0, 38);
    let braked = false;
    drive(car, 2.0, input({ throttle: 1 }), (t) => {
      if (t.braking) braked = true;
    });
    expect(braked).toBe(false);
  });
});

describe('PorschePhysics: stop-hold before reverse', () => {
  const track = bigCircleTrack();

  function timeUntilReverse(mode: HandlingMode): number {
    const car = makeCar(track, mode);
    car.setPose(0, 0, 0, 0);
    let reverseAt = Infinity;
    drive(car, 1.5, input({ brake: 1 }), (_t, time) => {
      if (reverseAt === Infinity && forwardSpeed(car) < -0.05) reverseAt = time;
    });
    return reverseAt;
  }

  it('Easy mode holds the car still for ~0.55 s before reversing', () => {
    const t = timeUntilReverse('easy');
    expect(t).toBeGreaterThanOrEqual(0.55);
    expect(t).toBeLessThan(0.75);
  });

  it('Sport mode reverses much sooner (~0.14 s hold)', () => {
    const t = timeUntilReverse('sport');
    expect(t).toBeGreaterThanOrEqual(0.14);
    expect(t).toBeLessThan(0.35);
  });

  it('braking from speed stops the car and then holds before reversing', () => {
    const car = makeCar(track, 'easy');
    car.setPose(0, 0, 0, 8);
    let stoppedAt = Infinity;
    let reverseAt = Infinity;
    drive(car, 2.5, input({ brake: 1 }), (_t, time) => {
      const v = forwardSpeed(car);
      if (stoppedAt === Infinity && Math.abs(v) < 0.3) stoppedAt = time;
      if (reverseAt === Infinity && v < -0.05) reverseAt = time;
    });
    expect(stoppedAt).toBeLessThan(1.0);
    expect(reverseAt - stoppedAt).toBeGreaterThanOrEqual(0.45);
  });

  it('enters reverse gear (0) once the hold is over', () => {
    const car = makeCar(track, 'easy');
    car.setPose(0, 0, 0, 0);
    const t = drive(car, 1.5, input({ brake: 1 }));
    expect(t.gear).toBe(0);
  });
});

describe('PorschePhysics: controls disabled', () => {
  it('keeps the car parked when controls are disabled', () => {
    const car = new PorschePhysics(bigCircleTrack());
    car.setPose(0, 0, 0, 0);
    let t = car.step(DT, input({ throttle: 1 }), false);
    for (let i = 0; i < 120; i++) t = car.step(DT, input({ throttle: 1 }), false);
    expect(t.speedMs).toBe(0);
  });
});
