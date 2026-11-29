/**
 * Spatial engine sound for the AI rivals. A small fixed pool of voices (default 3) plays the
 * nearest rivals only, so a full 6-car grid costs the same CPU as three cars. Each voice is two
 * looping flat-6 samples (low + high zone) crossfaded by RPM, then a throttle/distance lowpass,
 * a distance gain and a stereo pan. Pitch follows RPM plus a gentle Doppler shift.
 */

export interface OpponentSoundSource {
  id: string;
  /** World position (m). */
  x: number;
  y: number;
  z: number;
  /** World velocity (m/s). */
  vx: number;
  vz: number;
  rpm: number;
  /** 0..1 */
  throttle: number;
}

export interface SoundListener {
  x: number;
  y: number;
  z: number;
  /** Camera right vector (unit, world XZ). */
  rightX: number;
  rightZ: number;
  /** Camera forward vector (unit, world XZ). */
  fwdX: number;
  fwdZ: number;
  /** Listener velocity (m/s), for Doppler. */
  vx: number;
  vz: number;
}

export const OPPONENT_VOICES = 3;
/** Rivals farther than this are silent (m). */
export const OPPONENT_AUDIBLE_M = 160;
const SPEED_OF_SOUND = 343;

/** Distance gain: full at <= 6 m, inverse-distance roll-off, faded to 0 at OPPONENT_AUDIBLE_M. */
export function opponentDistanceGain(distM: number): number {
  const ref = 6;
  const d = Math.max(ref, distM);
  const inv = ref / (ref + 1.35 * (d - ref));
  const edge = Math.min(1, Math.max(0, (OPPONENT_AUDIBLE_M - distM) / 40));
  return inv * edge;
}

/** Air absorption + rear-facing exhaust: farther / quieter-throttle cars sound duller. */
export function opponentCutoffHz(distM: number, throttle: number): number {
  const air = 9000 / (1 + distM * 0.045);
  return Math.max(450, Math.min(9000, air * (0.62 + 0.38 * Math.min(1, Math.max(0, throttle)))));
}

/** Doppler pitch factor (>1 approaching, <1 receding), softened to 60 % for a natural feel. */
export function dopplerFactor(src: OpponentSoundSource, lis: SoundListener): number {
  const dx = lis.x - src.x;
  const dz = lis.z - src.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.5) return 1;
  const ux = dx / d;
  const uz = dz / d;
  const vs = src.vx * ux + src.vz * uz; // source speed toward listener
  const vl = lis.vx * ux + lis.vz * uz; // listener speed away from source
  const raw = (SPEED_OF_SOUND - vl) / Math.max(60, SPEED_OF_SOUND - vs);
  const soft = 1 + (raw - 1) * 0.6;
  return Math.min(1.25, Math.max(0.8, soft));
}

/** Stereo pan -1 (left) .. +1 (right) from the listener's point of view. */
export function opponentPan(src: OpponentSoundSource, lis: SoundListener): number {
  const dx = src.x - lis.x;
  const dz = src.z - lis.z;
  const d = Math.hypot(dx, dz);
  if (d < 0.5) return 0;
  const side = (dx * lis.rightX + dz * lis.rightZ) / d;
  return Math.max(-0.85, Math.min(0.85, side * 0.85));
}

/** Equal-power low/high zone weights for an RPM (low sample peaks ~4400, high ~7250). */
export function zoneWeights(rpm: number): { low: number; high: number } {
  const t = Math.min(1, Math.max(0, (rpm - 4300) / 3200));
  return { low: Math.cos(t * Math.PI * 0.5), high: Math.sin(t * Math.PI * 0.5) };
}

/**
 * Pick which rivals get a voice: the nearest audible ones, keeping a rival that already has a
 * voice on it (no swaps while the set is unchanged). Returns ids per voice slot (null = silent).
 */
export function assignVoices(
  sources: OpponentSoundSource[],
  lis: SoundListener,
  current: Array<string | null>,
  voices = current.length
): Array<string | null> {
  const ranked = sources
    .map((s) => ({ id: s.id, d: Math.hypot(s.x - lis.x, s.y - lis.y, s.z - lis.z) }))
    .filter((r) => r.d < OPPONENT_AUDIBLE_M)
    .sort((a, b) => a.d - b.d)
    .slice(0, voices)
    .map((r) => r.id);
  const next: Array<string | null> = new Array(voices).fill(null);
  const pending = new Set(ranked);
  for (let i = 0; i < voices; i++) {
    const id = current[i] ?? null;
    if (id !== null && pending.has(id)) {
      next[i] = id;
      pending.delete(id);
    }
  }
  for (let i = 0; i < voices && pending.size > 0; i++) {
    if (next[i] === null) {
      const id = pending.values().next().value as string;
      next[i] = id;
      pending.delete(id);
    }
  }
  return next;
}

interface Voice {
  low: AudioBufferSourceNode;
  high: AudioBufferSourceNode;
  lowGain: GainNode;
  highGain: GainNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  pan: StereoPannerNode;
  carId: string | null;
}

export interface OpponentSampleSet {
  low: AudioBuffer;
  lowBaseRpm: number;
  high: AudioBuffer;
  highBaseRpm: number;
}

export class OpponentEngineVoices {
  private readonly voices: Voice[] = [];
  private assignment: Array<string | null>;
  /** Overall rival mix level (the player's own engine stays dominant). */
  private readonly level = 0.42;

  constructor(
    private readonly ctx: AudioContext,
    destination: AudioNode,
    private readonly samples: OpponentSampleSet,
    count = OPPONENT_VOICES
  ) {
    this.assignment = new Array(count).fill(null);
    for (let i = 0; i < count; i++) {
      const mk = (buf: AudioBuffer, offset: number) => {
        const s = ctx.createBufferSource();
        s.buffer = buf;
        s.loop = true;
        s.start(0, offset % Math.max(0.1, buf.duration - 0.05));
        return s;
      };
      const low = mk(samples.low, 0.21 + i * 0.37);
      const high = mk(samples.high, 0.13 + i * 0.29);
      const lowGain = ctx.createGain();
      const highGain = ctx.createGain();
      lowGain.gain.value = 0;
      highGain.gain.value = 0;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.Q.value = 0.7;
      filter.frequency.value = 2000;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const pan = ctx.createStereoPanner();
      low.connect(lowGain).connect(filter);
      high.connect(highGain).connect(filter);
      filter.connect(gain).connect(pan).connect(destination);
      this.voices.push({ low, high, lowGain, highGain, filter, gain, pan, carId: null });
    }
  }

  /** Which rival each voice plays (for tests / QA). */
  getAssignment(): Array<string | null> {
    return [...this.assignment];
  }

  update(sources: OpponentSoundSource[], lis: SoundListener | null): void {
    const now = this.ctx.currentTime;
    this.assignment = lis ? assignVoices(sources, lis, this.assignment) : this.assignment.map(() => null);
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      const id = this.assignment[i];
      const src = id ? sources.find((s) => s.id === id) : undefined;
      if (!src || !lis) {
        v.gain.gain.setTargetAtTime(0, now, 0.08);
        v.carId = null;
        continue;
      }
      // A voice moving to a different rival fades through quickly instead of jumping.
      const swapped = v.carId !== src.id;
      v.carId = src.id;
      const dist = Math.hypot(src.x - lis.x, src.y - lis.y, src.z - lis.z);
      const rpm = Math.min(9200, Math.max(900, src.rpm));
      const doppler = dopplerFactor(src, lis);
      const w = zoneWeights(rpm);
      const tc = swapped ? 0.06 : 0.03;
      v.low.playbackRate.setTargetAtTime(Math.min(2.0, Math.max(0.3, (rpm / this.samples.lowBaseRpm) * doppler)), now, tc);
      v.high.playbackRate.setTargetAtTime(Math.min(2.0, Math.max(0.3, (rpm / this.samples.highBaseRpm) * doppler)), now, tc);
      v.lowGain.gain.setTargetAtTime(w.low, now, 0.04);
      v.highGain.gain.setTargetAtTime(w.high, now, 0.04);
      v.filter.frequency.setTargetAtTime(opponentCutoffHz(dist, src.throttle), now, 0.05);
      const load = 0.55 + 0.45 * Math.min(1, Math.max(0, src.throttle));
      v.gain.gain.setTargetAtTime(this.level * load * opponentDistanceGain(dist), now, swapped ? 0.12 : 0.05);
      v.pan.pan.setTargetAtTime(opponentPan(src, lis), now, 0.05);
    }
  }

  silence(): void {
    this.update([], null);
  }
}
