import { describe, expect, it } from 'vitest';
import {
  OPPONENT_AUDIBLE_M,
  OPPONENT_VOICES,
  OpponentSoundSource,
  SoundListener,
  assignVoices,
  dopplerFactor,
  opponentCutoffHz,
  opponentDistanceGain,
  opponentPan,
  zoneWeights,
} from '../src/game/OpponentAudio';

const listener: SoundListener = { x: 0, y: 1.5, z: 0, rightX: 1, rightZ: 0, fwdX: 0, fwdZ: -1, vx: 0, vz: 0 };
const car = (id: string, x: number, z: number, vx = 0, vz = 0): OpponentSoundSource => ({
  id, x, y: 1, z, vx, vz, rpm: 6000, throttle: 1,
});

describe('Rival engine audio', () => {
  it('gets quieter and duller with distance, silent beyond the audible range', () => {
    expect(opponentDistanceGain(2)).toBeCloseTo(1);
    let prev = Infinity;
    for (const d of [5, 15, 40, 80, 120, 150]) {
      const g = opponentDistanceGain(d);
      expect(g).toBeLessThan(prev + 1e-9);
      prev = g;
    }
    expect(opponentDistanceGain(OPPONENT_AUDIBLE_M + 1)).toBe(0);
    expect(opponentCutoffHz(5, 1)).toBeGreaterThan(opponentCutoffHz(100, 1));
    expect(opponentCutoffHz(20, 1)).toBeGreaterThan(opponentCutoffHz(20, 0));
  });

  it('pans to the side the rival is on', () => {
    expect(opponentPan(car('a', 10, 0), listener)).toBeGreaterThan(0.5);
    expect(opponentPan(car('a', -10, 0), listener)).toBeLessThan(-0.5);
    expect(Math.abs(opponentPan(car('a', 0, -20), listener))).toBeLessThan(0.05);
  });

  it('Doppler: higher pitch approaching, lower going away, gently capped', () => {
    expect(dopplerFactor(car('a', 0, -50, 0, 40), listener)).toBeGreaterThan(1.02); // driving at us
    expect(dopplerFactor(car('a', 0, -50, 0, -40), listener)).toBeLessThan(0.98); // driving away
    expect(dopplerFactor(car('a', 0, -50, 0, 300), listener)).toBeLessThanOrEqual(1.25);
    expect(dopplerFactor(car('a', 0, -50), listener)).toBeCloseTo(1);
  });

  it('crossfades the low and high flat-6 samples with equal power', () => {
    for (const rpm of [3000, 5000, 6200, 7400, 9000]) {
      const w = zoneWeights(rpm);
      expect(w.low ** 2 + w.high ** 2).toBeCloseTo(1);
    }
    expect(zoneWeights(3000).low).toBeCloseTo(1);
    expect(zoneWeights(9000).high).toBeCloseTo(1);
  });

  it('gives the voices to the nearest rivals only, without needless swaps', () => {
    const cars = [car('far', 0, -140), car('a', 0, -10), car('b', 5, 20), car('c', -30, 0), car('d', 60, 0), car('gone', 0, 400)];
    const first = assignVoices(cars, listener, new Array(OPPONENT_VOICES).fill(null));
    expect(OPPONENT_VOICES).toBe(3);
    expect(new Set(first)).toEqual(new Set(['a', 'b', 'c']));
    // 'c' falls back, 'd' comes close: only c's voice changes hands.
    const moved = cars.map((c) => (c.id === 'c' ? { ...c, x: -120 } : c.id === 'd' ? { ...c, x: 8 } : c));
    const second = assignVoices(moved, listener, first);
    for (let i = 0; i < first.length; i++) {
      if (first[i] !== 'c') expect(second[i]).toBe(first[i]);
      else expect(second[i]).toBe('d');
    }
    // Out of range rivals are never voiced.
    expect(assignVoices([car('gone', 0, 400)], listener, [null, null, null])).toEqual([null, null, null]);
  });
});
