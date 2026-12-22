/** One tone of a horn: harmonically rich oscillators through a filter, with an optional pitch glide. */
interface Toot {
  at: number;
  dur: number;
  freqs: number[];
  /** Pitch multiplier reached by the end of the toot. */
  glide?: number;
  wave: OscillatorType;
  filter: BiquadFilterType;
  cutoff: number;
  /** Filter frequency at the end of the toot (default: unchanged). */
  cutoffEnd?: number;
  q?: number;
  vol: number;
}

const HORNS: Record<string, Toot[]> = {
  // Two nasal quacks
  duck: [
    { at: 0, dur: 0.17, freqs: [310], glide: 0.7, wave: 'sawtooth', filter: 'bandpass', cutoff: 1250, cutoffEnd: 850, q: 3, vol: 0.9 },
    { at: 0.23, dur: 0.2, freqs: [290], glide: 0.66, wave: 'sawtooth', filter: 'bandpass', cutoff: 1200, cutoffEnd: 800, q: 3, vol: 0.9 },
  ],
  // Deep ferry horn
  ship: [{ at: 0, dur: 1.8, freqs: [98, 99.2, 147, 196], glide: 0.98, wave: 'sawtooth', filter: 'lowpass', cutoff: 620, vol: 0.55 }],
  // Short-long train chord
  train: [
    { at: 0, dur: 0.3, freqs: [311, 370, 466, 622], wave: 'sawtooth', filter: 'lowpass', cutoff: 2100, vol: 0.42 },
    { at: 0.4, dur: 0.95, freqs: [311, 370, 466, 622], glide: 0.985, wave: 'sawtooth', filter: 'lowpass', cutoff: 2100, vol: 0.42 },
  ],
  // Rubber-bulb honk: up, then down
  clown: [
    { at: 0, dur: 0.16, freqs: [330], glide: 1.35, wave: 'square', filter: 'bandpass', cutoff: 950, q: 2, vol: 0.7 },
    { at: 0.2, dur: 0.3, freqs: [250], glide: 0.72, wave: 'square', filter: 'bandpass', cutoff: 800, q: 2, vol: 0.75 },
  ],
  // Moo: closed "m" opening to "uu"
  cow: [
    { at: 0, dur: 0.35, freqs: [135, 136], glide: 1.25, wave: 'sawtooth', filter: 'lowpass', cutoff: 260, cutoffEnd: 700, q: 4, vol: 0.5 },
    { at: 0.32, dur: 1.15, freqs: [169, 170.3], glide: 0.72, wave: 'sawtooth', filter: 'lowpass', cutoff: 760, cutoffEnd: 330, q: 4, vol: 0.55 },
  ],
  // Bleep sequence
  robot: [523, 784, 659, 1047, 392].map((f, i) => ({
    at: i * 0.12,
    dur: i === 4 ? 0.25 : 0.1,
    freqs: [f, f * 1.5],
    wave: 'square' as const,
    filter: 'lowpass' as const,
    cutoff: 2600,
    vol: 0.28,
  })),
};

export interface PlayingHorn {
  /** Length in seconds. */
  duration: number;
  /** Cut the horn off (short fade, no click). */
  stop(): void;
}

/** Synthesize one of the garage horns into `out`. Unknown ids return null. */
export function playHorn(ctx: BaseAudioContext, out: AudioNode, id: string): PlayingHorn | null {
  if (!Object.hasOwn(HORNS, id)) return null;
  const toots = HORNS[id];
  const t0 = ctx.currentTime + 0.01;
  const bus = ctx.createGain();
  bus.gain.value = 0.6;
  bus.connect(out);
  const sources: OscillatorNode[] = [];
  let duration = 0;

  for (const toot of toots) {
    const start = t0 + toot.at;
    const end = start + toot.dur;
    duration = Math.max(duration, toot.at + toot.dur);
    const filter = ctx.createBiquadFilter();
    filter.type = toot.filter;
    filter.Q.value = toot.q ?? 0.8;
    filter.frequency.setValueAtTime(toot.cutoff, start);
    filter.frequency.linearRampToValueAtTime(toot.cutoffEnd ?? toot.cutoff, end);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.exponentialRampToValueAtTime(toot.vol, start + 0.025);
    env.gain.setValueAtTime(toot.vol, end - 0.05);
    env.gain.exponentialRampToValueAtTime(0.0001, end);
    filter.connect(env).connect(bus);
    for (const f of toot.freqs) {
      const osc = ctx.createOscillator();
      osc.type = toot.wave;
      osc.frequency.setValueAtTime(f, start);
      osc.frequency.linearRampToValueAtTime(f * (toot.glide ?? 1), end);
      const level = ctx.createGain();
      level.gain.value = 1 / toot.freqs.length;
      osc.connect(level).connect(filter);
      osc.start(start);
      osc.stop(end + 0.02);
      sources.push(osc);
    }
  }

  return {
    duration,
    stop() {
      bus.gain.setTargetAtTime(0, ctx.currentTime, 0.015);
      for (const osc of sources) osc.stop(ctx.currentTime + 0.08);
    },
  };
}
