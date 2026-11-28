import { describe, expect, it } from 'vitest';
import { HandlingMode, PorschePhysics } from '../src/game/PorschePhysics';
import {
  AIDriver,
  buildRacingLine,
  buildSpeedProfile,
  handlingPaceScale,
  invertAnalogSteerCurve,
  wrapDelta,
} from '../src/game/RaceAI';
import { IDLE, loadOuluTrack, simulateRace } from './helpers/raceSim';
import { stadiumTrack } from './helpers/syntheticTrack';

describe('RaceAI: helpers', () => {
  it('wrapDelta gives the shortest signed distance around the loop', () => {
    expect(wrapDelta(10, 5, 100)).toBeCloseTo(5);
    expect(wrapDelta(5, 10, 100)).toBeCloseTo(-5);
    expect(wrapDelta(2, 98, 100)).toBeCloseTo(4); // forward across the line
    expect(wrapDelta(98, 2, 100)).toBeCloseTo(-4);
  });

  it('invertAnalogSteerCurve is the inverse of the physics stick curve', () => {
    const curve = (x: number) => Math.sign(x) * (0.55 * Math.abs(x) + 0.45 * Math.pow(Math.abs(x), 2.1));
    for (const y of [-1, -0.6, -0.2, 0, 0.05, 0.3, 0.75, 1]) {
      expect(curve(invertAnalogSteerCurve(y))).toBeCloseTo(y, 4);
    }
  });

  it('opponents are gentlest in Easy (Kids) and fastest in GT3 Track', () => {
    expect(handlingPaceScale('easy')).toBeLessThan(handlingPaceScale('sport'));
    expect(handlingPaceScale('sport')).toBeLessThan(handlingPaceScale('track'));
    expect(handlingPaceScale('track')).toBeLessThanOrEqual(1);
  });
});

describe('RaceAI: racing line & speed profile', () => {
  const track = stadiumTrack(300, 22, 2);

  it('racing line stays inside the barriers and cuts to the inside of corners', () => {
    const line = buildRacingLine(track);
    const maxOff = track.halfWidth - 1.7;
    for (const off of line) expect(Math.abs(off)).toBeLessThanOrEqual(maxOff + 1e-9);
    // At the apex the line sits on the inside: right turn (-curvature) -> right of centre (+offset).
    const apexIdx = track.curvatures.reduce((best, c, i, arr) => (Math.abs(c) > Math.abs(arr[best]) ? i : best), 0);
    const insideSign = -Math.sign(track.curvatures[apexIdx]);
    expect(line[apexIdx] * insideSign).toBeGreaterThan(2);
  });

  it('target speed drops for hairpins and respects each mode top speed', () => {
    for (const mode of ['easy', 'sport'] as HandlingMode[]) {
      const car = new PorschePhysics(track);
      car.setHandlingMode(mode);
      const profile = buildSpeedProfile(track, car);
      const apexIdx = track.curvatures.reduce((best, c, i, arr) => (Math.abs(c) > Math.abs(arr[best]) ? i : best), 0);
      const straightMid = 75; // middle of the first 300 m straight (2 m spacing)
      expect(profile[apexIdx]).toBeLessThan(profile[straightMid] * 0.7);
      const cap = mode === 'easy' ? 40.5 : 65.5;
      for (const v of profile) expect(v).toBeLessThanOrEqual(cap);
    }
  });
});

describe('RaceAI: driving the PorschePhysics car', () => {
  it('laps a hairpin stadium in every handling mode without touching the barriers', () => {
    const track = stadiumTrack(300, 22, 2);
    for (const mode of ['easy', 'sport', 'track'] as HandlingMode[]) {
      const car = new PorschePhysics(track);
      car.setHandlingMode(mode);
      car.setPose(0, 0, 0, 0);
      const ai = new AIDriver('ai', track, car, { skill: 1, laneBias: 0, aggression: 0.5, seed: 1 });
      ai.reset();
      let travelled = 0;
      let prevS = car.trackSample.s;
      for (let i = 0; i < 60 * 70; i++) {
        car.step(1 / 60, ai.computeInput(1 / 60, [], i / 60), true);
        travelled += wrapDelta(car.trackSample.s, prevS, track.totalLength);
        prevS = car.trackSample.s;
      }
      expect(travelled, mode).toBeGreaterThan(track.totalLength * 2);
      expect(car.wallHits, mode).toBe(0);
    }
  });

  it('does not rear-end a slow car ahead: it overtakes or tucks in behind', () => {
    const track = stadiumTrack(500, 22, 2);
    const ai = new PorschePhysics(track);
    ai.setHandlingMode('sport');
    ai.setPose(0, 0, 0, 25);
    const driver = new AIDriver('ai', track, ai, { skill: 1, laneBias: 0, aggression: 0.6, seed: 3 });
    driver.reset();
    // A slow car 30 m ahead on the centreline doing 12 m/s.
    let slowS = ai.trackSample.s + 30;
    let minGap = Infinity;
    for (let i = 0; i < 60 * 6; i++) {
      slowS += 12 / 60;
      const gap = wrapDelta(slowS, ai.trackSample.s, track.totalLength);
      // Only count the gap while directly behind (lateral overlap less than a car width).
      if (gap > 0 && Math.abs(ai.trackSample.lateralOffset) < 1.9) minGap = Math.min(minGap, gap);
      const input = driver.computeInput(1 / 60, [{ id: 'slow', s: slowS, lateral: 0, speedMs: 12 }], i / 60);
      ai.step(1 / 60, input, true);
    }
    // Either it is past the slow car, or it never got closer than a safe following distance.
    const finalGap = wrapDelta(slowS, ai.trackSample.s, track.totalLength);
    expect(finalGap < -5 || minGap > 4.6).toBe(true);
  });

  it('never engages reverse when told to stop behind traffic', () => {
    const track = stadiumTrack(400, 22, 2);
    const car = new PorschePhysics(track);
    car.setHandlingMode('easy');
    car.setPose(0, 0, 0, 10);
    const driver = new AIDriver('ai', track, car, { skill: 1, laneBias: 0, aggression: 0, seed: 3 });
    driver.reset();
    const blockerS = car.trackSample.s + 14;
    for (let i = 0; i < 60 * 4; i++) {
      const input = driver.computeInput(1 / 60, [{ id: 'wall', s: blockerS, lateral: car.trackSample.lateralOffset, speedMs: 0 }], i / 60);
      car.step(1 / 60, input, true);
      expect(car.gear).not.toBe(0);
    }
    car.step(1 / 60, IDLE, true);
    expect(wrapDelta(blockerS, car.trackSample.s, track.totalLength)).toBeGreaterThan(4.6);
  });
});

describe('Race: full 3-lap race on the Oulu Street Circuit', () => {
  const track = loadOuluTrack();

  for (const mode of ['easy', 'sport', 'track'] as HandlingMode[]) {
    it(`6-car field finishes cleanly in ${mode} mode`, () => {
      const res = simulateRace(track, mode, 5);
      const standings = res.director.getStandings();
      expect(standings).toHaveLength(6);
      expect(standings.every((r) => r.finished)).toBe(true);
      // Nobody needed a stuck-reset, and nobody hammered the barriers.
      for (const c of res.cars) {
        expect(c.recoveries, c.id).toBe(0);
        expect(c.physics.wallHits, c.id).toBeLessThanOrEqual(3);
      }
      // Clean racing: few hard (> 4 m/s closing) hits over the whole race.
      expect(res.hardContacts).toBeLessThanOrEqual(4);
      // Average lap time is plausible for the 911 on this 2.01 km street circuit.
      const winnerTime = standings[0].finishTime!;
      const avgLap = winnerTime / 3;
      expect(avgLap).toBeGreaterThan(55);
      expect(avgLap).toBeLessThan(mode === 'easy' ? 90 : 72);
      // The field is spread realistically but stays within reach (< 30 s winner to last).
      expect(standings[5].gapToLeader!).toBeGreaterThan(0.5);
      expect(standings[5].gapToLeader!).toBeLessThan(30);
    });
  }

  it('opponents in GT3 Track are faster than in Easy (Kids)', () => {
    const easy = simulateRace(track, 'easy', 3);
    const trk = simulateRace(track, 'track', 3);
    const lead = (r: typeof easy) =>
      r.director.getStandings().find((row) => row.id === 'ai1')!.finishTime!;
    expect(lead(trk)).toBeLessThan(lead(easy) - 10);
  });
});
