import { describe, expect, it } from 'vitest';
import { PRIZES } from '../src/game/Garage';
import { playHorn } from '../src/game/HornSounds';

/** Minimal WebAudio stand-in that remembers when its oscillators run. */
function fakeAudio() {
  const oscillators: Array<{ startAt: number; stopAt: number }> = [];
  const param = () => ({
    value: 0,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime(v: number) {
      if (v <= 0) throw new RangeError('exponential ramp to zero');
    },
    cancelScheduledValues() {},
    setTargetAtTime() {},
  });
  const node = (extra = {}) => ({
    gain: param(),
    frequency: param(),
    detune: param(),
    Q: param(),
    type: '',
    connect: (n: unknown) => n,
    disconnect() {},
    ...extra,
  });
  const ctx = {
    currentTime: 5,
    createGain: () => node(),
    createBiquadFilter: () => node(),
    createOscillator: () => {
      const rec = { startAt: -1, stopAt: -1 };
      oscillators.push(rec);
      return node({ start: (t: number) => (rec.startAt = t), stop: (t: number) => (rec.stopAt = t) });
    },
  };
  return { ctx: ctx as unknown as BaseAudioContext, out: node() as unknown as AudioNode, oscillators };
}

describe('HornSounds', () => {
  const horns = PRIZES.filter((p) => p.kind === 'horn');

  it.each(horns.map((h) => h.id))('%s plays a short toot that ends by itself', (id) => {
    const { ctx, out, oscillators } = fakeAudio();
    const horn = playHorn(ctx, out, id)!;
    expect(horn.duration).toBeGreaterThanOrEqual(0.2);
    expect(horn.duration).toBeLessThanOrEqual(2);
    expect(oscillators.length).toBeGreaterThan(0);
    for (const o of oscillators) {
      expect(o.startAt).toBeGreaterThanOrEqual(5);
      expect(o.stopAt).toBeGreaterThan(o.startAt);
    }
  });

  it('stop() cuts the toot short', () => {
    const { ctx, out, oscillators } = fakeAudio();
    playHorn(ctx, out, 'ship')!.stop();
    for (const o of oscillators) expect(o.stopAt).toBeLessThan(5.2);
  });

  it('ignores an unknown horn', () => {
    const { ctx, out } = fakeAudio();
    expect(playHorn(ctx, out, 'nope')).toBeNull();
  });
});
