import { describe, expect, it } from 'vitest';
import {
  PODIUM_ARRIVE_M,
  PODIUM_MAX_S,
  PODIUM_STUCK_S,
  nextStuckTime,
  podiumDriveDone,
} from '../src/game/PodiumGuide';

describe('podium drive', () => {
  it('is not done while far from the marker and still moving', () => {
    expect(podiumDriveDone(60, 30, false, 0, 5)).toBe(false);
  });

  it('is done once stopped at the marker', () => {
    expect(podiumDriveDone(PODIUM_ARRIVE_M, 2, false, 0, 5)).toBe(true);
  });

  it('is not done at the marker while still fast; it waits for braking', () => {
    expect(podiumDriveDone(PODIUM_ARRIVE_M, 30, false, 0, 5)).toBe(false);
  });

  it('is done when driven past the marker, so the car never runs into the podium', () => {
    expect(podiumDriveDone(8, 30, true, 0, 5)).toBe(true);
  });

  it('is done when stuck or out of time', () => {
    expect(podiumDriveDone(40, 0, false, PODIUM_STUCK_S, 20)).toBe(true);
    expect(podiumDriveDone(40, 0, false, 0, PODIUM_MAX_S)).toBe(true);
  });

  it('accumulates stopped time and resets when the car moves again', () => {
    let stuck = 0;
    for (let i = 0; i < 60; i++) stuck = nextStuckTime(stuck, 0.2, 0.1);
    expect(stuck).toBeCloseTo(6, 5);
    expect(nextStuckTime(stuck, 12, 0.1)).toBe(0);
  });
});
