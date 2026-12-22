import { PlayingHorn, playHorn } from './HornSounds';
import { OpponentEngineVoices, OpponentSoundSource, SoundListener } from './OpponentAudio';

interface SampleZoneConfig {
  id: string;
  url: string;
  baseRpm: number;
  minRpm: number;
  peakLow: number;
  peakHigh: number;
  maxRpm: number;
  trim: number;
}

interface ActiveZone {
  config: SampleZoneConfig;
  source: AudioBufferSourceNode;
  gain: GainNode;
}

const ON_THROTTLE_ZONES: SampleZoneConfig[] = [
  {
    id: 'idle',
    url: './audio/gt3_idle.wav',
    baseRpm: 1150,
    minRpm: 600,
    peakLow: 900,
    peakHigh: 1850,
    maxRpm: 3300,
    trim: 1.05,
  },
  {
    id: 'low',
    url: './audio/gt3_low_on.wav',
    baseRpm: 4400,
    minRpm: 1650,
    peakLow: 3100,
    peakHigh: 4700,
    maxRpm: 5900,
    trim: 1.0,
  },
  {
    id: 'mid',
    url: './audio/gt3_mid_on.wav',
    baseRpm: 5700,
    minRpm: 4300,
    peakLow: 5250,
    peakHigh: 6350,
    maxRpm: 7350,
    trim: 1.02,
  },
  {
    id: 'high',
    url: './audio/gt3_high_on.wav',
    baseRpm: 7250,
    minRpm: 5850,
    peakLow: 6850,
    peakHigh: 7850,
    maxRpm: 8650,
    trim: 1.05,
  },
  {
    id: 'scream',
    url: './audio/gt3_scream_on.wav',
    baseRpm: 8600,
    minRpm: 7450,
    peakLow: 8300,
    peakHigh: 9600,
    maxRpm: 10500,
    trim: 1.12,
  },
];

const DECEL_SAMPLE = {
  url: './audio/gt3_decel.wav',
  baseRpm: 4800,
};

const SHIFT_UP_URL = './audio/gt3_shift_up.wav';
const SHIFT_DOWN_URL = './audio/gt3_shift_down.wav';

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function zoneEnvelope(rpm: number, z: SampleZoneConfig): number {
  if (rpm <= z.minRpm || rpm >= z.maxRpm) return 0;
  if (rpm >= z.peakLow && rpm <= z.peakHigh) return 1;
  if (rpm < z.peakLow) {
    const t = (rpm - z.minRpm) / Math.max(1, z.peakLow - z.minRpm);
    return Math.sin(t * Math.PI * 0.5);
  }
  const t = (z.maxRpm - rpm) / Math.max(1, z.maxRpm - z.peakHigh);
  return Math.sin(t * Math.PI * 0.5);
}

function makeSoftClipCurve(amount: number, samples = 1024): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  const k = Math.max(0.5, amount);
  const norm = Math.tanh(k);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    curve[i] = Math.tanh(x * k) / norm;
  }
  return curve;
}

export class EngineAudio {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;

  // Real Porsche 911 GT3 R sample layers
  private prefetched = new Map<string, Promise<ArrayBuffer | null>>();
  private samplesReady = false;
  private zones: ActiveZone[] = [];
  private decelSource: AudioBufferSourceNode | null = null;
  private decelGain: GainNode | null = null;
  private shiftUpBuf: AudioBuffer | null = null;
  private shiftDownBuf: AudioBuffer | null = null;

  // Engine tone & dynamics chain
  private onBus: GainNode | null = null;
  private onLoadFilter: BiquadFilterNode | null = null;
  private midSnarlEQ: BiquadFilterNode | null = null;
  private ignitionCutGain: GainNode | null = null;
  private sampleMasterGain: GainNode | null = null;

  // Fallback synth (only active briefly while WAVs decode)
  private fallbackGain: GainNode | null = null;
  private fbOsc1: OscillatorNode | null = null;
  private fbOsc2: OscillatorNode | null = null;
  private fbFilter: BiquadFilterNode | null = null;

  // Sequential straight-cut gearbox whine
  private whineOsc1: OscillatorNode | null = null;
  private whineOsc2: OscillatorNode | null = null;
  private whineFilter: BiquadFilterNode | null = null;
  private whineGain: GainNode | null = null;

  // Tire screech & wind rush
  private noiseBuffer: AudioBuffer | null = null;
  private horn: PlayingHorn | null = null;
  private engineLevel: GainNode | null = null;
  private engineOff = false;
  private screechGain: GainNode | null = null;
  private screechFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;

  // AI rivals: pooled spatial voices sharing the decoded flat-6 samples
  private opponentVoices: OpponentEngineVoices | null = null;

  private muted = false;
  private initialized = false;
  private prevGear = 1;
  private prevThrottle = 0;
  private smoothThrottle = 0;
  private lastPopTime = 0;
  private limiterPhase = 0;

  private readonly masterVolume = 0.56;

  constructor() {
    this.preloadAssets();
  }

  private preloadAssets(): void {
    const urls = [
      ...ON_THROTTLE_ZONES.map((z) => z.url),
      DECEL_SAMPLE.url,
      SHIFT_UP_URL,
      SHIFT_DOWN_URL,
    ];
    for (const url of urls) {
      if (!this.prefetched.has(url)) {
        const p = fetch(url)
          .then((r) => (r.ok ? r.arrayBuffer() : null))
          .catch(() => null);
        this.prefetched.set(url, p);
      }
    }
  }

  init(): void {
    if (this.initialized) {
      if (this.ctx && this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    this.ctx = new AudioCtx();

    // Master dynamics compressor -> master gain -> destination
    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -11;
    this.compressor.knee.value = 14;
    this.compressor.ratio.value = 3.5;
    this.compressor.attack.value = 0.004;
    this.compressor.release.value = 0.14;

    this.master = this.ctx.createGain();
    this.master.gain.value = this.muted ? 0 : this.masterVolume;

    this.compressor.connect(this.master);
    this.master.connect(this.ctx.destination);

    // Ignition-cut & sample master stage
    this.ignitionCutGain = this.ctx.createGain();
    this.ignitionCutGain.gain.value = 1.0;

    this.sampleMasterGain = this.ctx.createGain();
    this.sampleMasterGain.gain.value = 0.0; // fades in once WAV buffers are decoded

    this.ignitionCutGain.connect(this.sampleMasterGain);
    this.engineLevel = this.ctx.createGain();
    this.engineLevel.gain.value = this.engineOff ? 0 : 1;
    this.sampleMasterGain.connect(this.engineLevel);
    this.engineLevel.connect(this.compressor);

    // On-throttle sample tone chain: boxer low-shelf -> metallic mid snarl -> throttle lowpass -> warm saturation
    this.onBus = this.ctx.createGain();
    this.onBus.gain.value = 0.9;

    const boxerLowShelf = this.ctx.createBiquadFilter();
    boxerLowShelf.type = 'lowshelf';
    boxerLowShelf.frequency.value = 165;
    boxerLowShelf.gain.value = 3.2;

    this.midSnarlEQ = this.ctx.createBiquadFilter();
    this.midSnarlEQ.type = 'peaking';
    this.midSnarlEQ.frequency.value = 1150;
    this.midSnarlEQ.Q.value = 1.05;
    this.midSnarlEQ.gain.value = 2.0;

    this.onLoadFilter = this.ctx.createBiquadFilter();
    this.onLoadFilter.type = 'lowpass';
    this.onLoadFilter.frequency.value = 4200;
    this.onLoadFilter.Q.value = 0.85;

    const exhaustDrive = this.ctx.createWaveShaper();
    exhaustDrive.curve = makeSoftClipCurve(1.45);
    exhaustDrive.oversample = '2x';

    this.onBus.connect(boxerLowShelf);
    boxerLowShelf.connect(this.midSnarlEQ);
    this.midSnarlEQ.connect(this.onLoadFilter);
    this.onLoadFilter.connect(exhaustDrive);
    exhaustDrive.connect(this.ignitionCutGain);

    // Off-throttle / overrun deceleration channel
    const decelFilter = this.ctx.createBiquadFilter();
    decelFilter.type = 'lowpass';
    decelFilter.frequency.value = 5400;
    decelFilter.Q.value = 0.7;

    this.decelGain = this.ctx.createGain();
    this.decelGain.gain.value = 0.0;
    this.decelGain.connect(decelFilter);
    decelFilter.connect(this.ignitionCutGain);

    // Sequential straight-cut gearbox whine (Porsche 911 GT3 R signature)
    this.whineOsc1 = this.ctx.createOscillator();
    this.whineOsc1.type = 'triangle';
    this.whineOsc1.frequency.value = 600;

    this.whineOsc2 = this.ctx.createOscillator();
    this.whineOsc2.type = 'sine';
    this.whineOsc2.frequency.value = 1200;

    const whine2Gain = this.ctx.createGain();
    whine2Gain.gain.value = 0.35;

    this.whineFilter = this.ctx.createBiquadFilter();
    this.whineFilter.type = 'bandpass';
    this.whineFilter.frequency.value = 1200;
    this.whineFilter.Q.value = 3.2;

    this.whineGain = this.ctx.createGain();
    this.whineGain.gain.value = 0;

    this.whineOsc1.connect(this.whineFilter);
    this.whineOsc2.connect(whine2Gain);
    whine2Gain.connect(this.whineFilter);
    this.whineFilter.connect(this.whineGain);
    this.whineGain.connect(this.compressor);

    this.whineOsc1.start();
    this.whineOsc2.start();

    // Shared white noise buffer for tire screech, wind rush, and exhaust crackle
    const bufferSize = this.ctx.sampleRate * 2;
    this.noiseBuffer = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
    const data = this.noiseBuffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = Math.random() * 2 - 1;
    }

    // Tire screech channel
    const screechSrc = this.ctx.createBufferSource();
    screechSrc.buffer = this.noiseBuffer;
    screechSrc.loop = true;

    this.screechFilter = this.ctx.createBiquadFilter();
    this.screechFilter.type = 'bandpass';
    this.screechFilter.frequency.value = 1320;
    this.screechFilter.Q.value = 5.2;

    this.screechGain = this.ctx.createGain();
    this.screechGain.gain.value = 0;

    screechSrc.connect(this.screechFilter);
    this.screechFilter.connect(this.screechGain);
    this.screechGain.connect(this.compressor);
    screechSrc.start();

    // High-speed aerodynamic wind/road rush
    const windSrc = this.ctx.createBufferSource();
    windSrc.buffer = this.noiseBuffer;
    windSrc.loop = true;

    this.windFilter = this.ctx.createBiquadFilter();
    this.windFilter.type = 'bandpass';
    this.windFilter.frequency.value = 420;
    this.windFilter.Q.value = 0.7;

    this.windGain = this.ctx.createGain();
    this.windGain.gain.value = 0;

    windSrc.connect(this.windFilter);
    this.windFilter.connect(this.windGain);
    this.windGain.connect(this.compressor);
    windSrc.start();

    // Brief fallback flat-6 synth until WAV buffers finish decoding
    this.fbFilter = this.ctx.createBiquadFilter();
    this.fbFilter.type = 'lowpass';
    this.fbFilter.frequency.value = 380;
    this.fbFilter.Q.value = 2.0;

    this.fallbackGain = this.ctx.createGain();
    this.fallbackGain.gain.value = 0.12;

    this.fbOsc1 = this.ctx.createOscillator();
    this.fbOsc1.type = 'sawtooth';
    this.fbOsc1.frequency.value = 60;

    this.fbOsc2 = this.ctx.createOscillator();
    this.fbOsc2.type = 'triangle';
    this.fbOsc2.frequency.value = 30;

    this.fbOsc1.connect(this.fbFilter);
    this.fbOsc2.connect(this.fbFilter);
    this.fbFilter.connect(this.fallbackGain);
    this.fallbackGain.connect(this.compressor);

    this.fbOsc1.start();
    this.fbOsc2.start();

    this.initialized = true;
    void this.loadAndStartSamples();
  }

  private async decodeUrl(url: string): Promise<AudioBuffer | null> {
    if (!this.ctx) return null;
    try {
      let ab: ArrayBuffer | null = null;
      const pending = this.prefetched.get(url);
      if (pending) {
        ab = await pending;
      }
      if (!ab) {
        const res = await fetch(url);
        if (!res.ok) return null;
        ab = await res.arrayBuffer();
      }
      return await this.ctx.decodeAudioData(ab.slice(0));
    } catch {
      return null;
    }
  }

  private async loadAndStartSamples(): Promise<void> {
    if (!this.ctx || !this.onBus || !this.decelGain) return;

    const [zoneBuffers, decelBuf, upBuf, downBuf] = await Promise.all([
      Promise.all(ON_THROTTLE_ZONES.map((z) => this.decodeUrl(z.url))),
      this.decodeUrl(DECEL_SAMPLE.url),
      this.decodeUrl(SHIFT_UP_URL),
      this.decodeUrl(SHIFT_DOWN_URL),
    ]);

    if (!this.ctx || !this.onBus || !this.decelGain) return;

    let loadedZones = 0;
    for (let i = 0; i < ON_THROTTLE_ZONES.length; i++) {
      const buf = zoneBuffers[i];
      if (!buf) continue;
      const cfg = ON_THROTTLE_ZONES[i];
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;

      const gain = this.ctx.createGain();
      gain.gain.value = 0;

      src.connect(gain);
      gain.connect(this.onBus);
      // Stagger start offsets slightly so parallel zones never phase-lock
      src.start(0, (i * 0.137) % Math.max(0.1, buf.duration - 0.05));
      this.zones.push({ config: cfg, source: src, gain });
      loadedZones++;
    }

    if (decelBuf) {
      this.decelSource = this.ctx.createBufferSource();
      this.decelSource.buffer = decelBuf;
      this.decelSource.loop = true;
      this.decelSource.connect(this.decelGain);
      this.decelSource.start(0, 0.11);
    }

    const lowIdx = ON_THROTTLE_ZONES.findIndex((z) => z.id === 'low');
    const highIdx = ON_THROTTLE_ZONES.findIndex((z) => z.id === 'high');
    const lowBuf = zoneBuffers[lowIdx];
    const highBuf = zoneBuffers[highIdx];
    if (lowBuf && highBuf && this.compressor) {
      this.opponentVoices = new OpponentEngineVoices(this.ctx, this.compressor, {
        low: lowBuf,
        lowBaseRpm: ON_THROTTLE_ZONES[lowIdx].baseRpm,
        high: highBuf,
        highBaseRpm: ON_THROTTLE_ZONES[highIdx].baseRpm,
      });
    }

    this.shiftUpBuf = upBuf;
    this.shiftDownBuf = downBuf;

    if (loadedZones > 0) {
      this.samplesReady = true;
      const now = this.ctx.currentTime;
      this.sampleMasterGain?.gain.setTargetAtTime(1.0, now, 0.08);
      if (this.fallbackGain) {
        this.fallbackGain.gain.setTargetAtTime(0.0, now, 0.06);
      }
    }
  }

  private triggerOneShot(buf: AudioBuffer | null, volume: number, rate = 1.0): void {
    if (!this.ctx || !this.compressor || !buf) return;
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = clamp(rate, 0.72, 1.35);

    const g = this.ctx.createGain();
    g.gain.value = volume;

    src.connect(g);
    g.connect(this.compressor);
    src.start();
  }

  private triggerExhaustCrackle(rpm: number): void {
    if (!this.ctx || !this.compressor || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    if (now - this.lastPopTime < 0.28) return;
    this.lastPopTime = now;

    const popCount = rpm > 7200 ? 3 : 2;
    for (let i = 0; i < popCount; i++) {
      const delay = 0.04 + i * (0.065 + Math.random() * 0.055);
      const t = now + delay;

      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;

      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 260 + Math.random() * 240;
      bp.Q.value = 1.8;

      const env = this.ctx.createGain();
      const peak = (0.14 + Math.random() * 0.12) * clamp((rpm - 4600) / 3800, 0.35, 1.0);
      env.gain.setValueAtTime(0.0001, t);
      env.gain.exponentialRampToValueAtTime(peak, t + 0.006);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.048);

      src.connect(bp);
      bp.connect(env);
      env.connect(this.compressor);

      src.start(t, Math.random() * 1.4, 0.06);
    }
  }

  update(rpm: number, throttle: number, gear: number, tireSlip: number, speedKmh = 0, braking = false): void {
    if (!this.initialized || !this.ctx) return;

    const now = this.ctx.currentTime;
    const safeRpm = clamp(rpm, 950, 9200);
    const rpmNorm = clamp((safeRpm - 1150) / 7850, 0, 1);
    const rawThrottle = clamp(throttle, 0, 1);

    // Smooth throttle slightly for natural acoustic load transitions
    this.smoothThrottle += (rawThrottle - this.smoothThrottle) * 0.28;
    const load = this.smoothThrottle;

    // Fallback synth update (only audible for the first ~50ms while WAVs decode)
    if (!this.samplesReady && this.fbOsc1 && this.fbOsc2 && this.fbFilter && this.fallbackGain) {
      const baseFreq = Math.max(32, (safeRpm / 60) * 3.0);
      this.fbOsc1.frequency.setTargetAtTime(baseFreq, now, 0.025);
      this.fbOsc2.frequency.setTargetAtTime(baseFreq * 0.5, now, 0.025);
      this.fbFilter.frequency.setTargetAtTime(240 + rpmNorm * 2200 + load * 600, now, 0.03);
      this.fallbackGain.gain.setTargetAtTime(0.10 + load * 0.12 + rpmNorm * 0.12, now, 0.04);
    }

    // Real Porsche 911 GT3 R multi-zone sample crossfader
    if (this.samplesReady && this.onBus && this.onLoadFilter && this.midSnarlEQ && this.decelGain && this.ignitionCutGain) {
      // 1. Compute normalized equal-power crossfade weights across active RPM zones
      let sumSq = 0;
      const rawWeights: number[] = [];
      for (const z of this.zones) {
        const w = zoneEnvelope(safeRpm, z.config);
        rawWeights.push(w);
        sumSq += w * w;
      }
      const norm = sumSq > 1e-6 ? 1 / Math.sqrt(sumSq) : 1;

      for (let i = 0; i < this.zones.length; i++) {
        const z = this.zones[i];
        const targetRate = clamp(safeRpm / z.config.baseRpm, 0.38, 1.85);
        z.source.playbackRate.setTargetAtTime(targetRate, now, 0.018);

        const w = rawWeights[i] * norm * z.config.trim;
        z.gain.gain.setTargetAtTime(w, now, 0.025);
      }

      // 2. On-throttle vs Off-throttle (overrun decel) balance
      const movingOverrun = clamp((safeRpm - 2100) / 2200, 0, 1);
      const offThrottleFrac = (1 - load) * movingOverrun;

      // On-throttle gain rises strongly with throttle and RPM
      const onBusTarget = (0.38 + load * 0.62) * (0.58 + rpmNorm * 0.52);
      this.onBus.gain.setTargetAtTime(onBusTarget, now, 0.03);

      // Dynamic intake/exhaust brightness & flat-6 metallic snarl
      const loadCutoff = 2200 + rpmNorm * 6500 + load * 6800;
      this.onLoadFilter.frequency.setTargetAtTime(clamp(loadCutoff, 1800, 16500), now, 0.028);
      this.midSnarlEQ.frequency.setTargetAtTime(850 + rpmNorm * 1050, now, 0.04);
      this.midSnarlEQ.gain.setTargetAtTime(1.0 + load * 3.8 + rpmNorm * 1.8, now, 0.035);

      // Off-throttle decel loop pitch & swell
      if (this.decelSource) {
        const decelRate = clamp(safeRpm / DECEL_SAMPLE.baseRpm, 0.35, 1.95);
        this.decelSource.playbackRate.setTargetAtTime(decelRate, now, 0.02);
      }
      const decelVol = offThrottleFrac * (0.55 + (braking ? 0.16 : 0) + rpmNorm * 0.28);
      this.decelGain.gain.setTargetAtTime(decelVol, now, 0.035);

      // 3. Real sequential upshift ignition-cut & downshift auto-blip
      if (gear > this.prevGear && this.prevGear > 0 && gear > 1) {
        // Crisp 55ms motorsport flat-shift ignition cut
        this.ignitionCutGain.gain.cancelScheduledValues(now);
        this.ignitionCutGain.gain.setValueAtTime(1.0, now);
        this.ignitionCutGain.gain.linearRampToValueAtTime(0.14, now + 0.014);
        this.ignitionCutGain.gain.setValueAtTime(0.14, now + 0.048);
        this.ignitionCutGain.gain.linearRampToValueAtTime(1.0, now + 0.085);

        // Real sequential upshift bark/clunk from the GT3 R recording
        this.triggerOneShot(this.shiftUpBuf, 0.42 + load * 0.25, 0.94 + rpmNorm * 0.12);
      } else if (gear < this.prevGear && gear > 0 && (speedKmh > 22 || safeRpm > 3400)) {
        // Real sequential downshift auto-blip from the GT3 R recording
        this.triggerOneShot(this.shiftDownBuf, 0.46, clamp(safeRpm / 6800, 0.82, 1.22));
      }

      // 4. Exhaust overrun crackle when snapping off throttle at high RPM
      if (this.prevThrottle > 0.48 && rawThrottle < 0.12 && safeRpm > 5000) {
        this.triggerExhaustCrackle(safeRpm);
      }

      // 5. Authentic 9000 RPM motorsport rev limiter stutter
      if (safeRpm > 8880 && rawThrottle > 0.65) {
        this.limiterPhase += 0.55;
        const cut = Math.sin(this.limiterPhase) > 0.15 ? 1.0 : 0.22;
        this.ignitionCutGain.gain.setTargetAtTime(cut, now, 0.008);
      }
    }

    // Sequential straight-cut gearbox whine (proportional to road speed, louder under load or hard decel)
    if (this.whineOsc1 && this.whineOsc2 && this.whineFilter && this.whineGain) {
      const effSpeed = speedKmh > 0.5 ? speedKmh : rpmNorm * 140;
      const whineFreq = 420 + effSpeed * 11.8;
      this.whineOsc1.frequency.setTargetAtTime(whineFreq, now, 0.03);
      this.whineOsc2.frequency.setTargetAtTime(whineFreq * 1.98, now, 0.03);
      this.whineFilter.frequency.setTargetAtTime(clamp(whineFreq * 1.15, 500, 4200), now, 0.03);

      const speedFactor = clamp((effSpeed - 12) / 140, 0, 1);
      const gearLoad = 0.45 + load * 0.55 + (braking ? 0.25 : 0);
      const whineVol = speedFactor * gearLoad * 0.038;
      this.whineGain.gain.setTargetAtTime(whineVol, now, 0.04);
    }

    // Tire screech (pitch shifts subtly with slip intensity)
    if (this.screechGain && this.screechFilter) {
      const slipVol = clamp((tireSlip - 0.16) * 0.42, 0, 0.26);
      this.screechGain.gain.setTargetAtTime(slipVol, now, 0.035);
      this.screechFilter.frequency.setTargetAtTime(1180 + tireSlip * 420, now, 0.04);
    }

    // Subtle high-speed aerodynamic wind/road rush
    if (this.windGain && this.windFilter) {
      const windNorm = clamp((speedKmh - 75) / 170, 0, 1);
      this.windGain.gain.setTargetAtTime(windNorm * windNorm * 0.12, now, 0.06);
      this.windFilter.frequency.setTargetAtTime(340 + windNorm * 580, now, 0.06);
    }

    this.prevGear = gear;
    this.prevThrottle = rawThrottle;
  }

  /** Victory fanfare (brass-style synth chords) with a crowd cheer, for the award ceremony. */
  playFanfare(): void {
    if (!this.ctx || !this.compressor) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime + 0.05;
    const bus = ctx.createGain();
    bus.gain.value = 0.5;
    bus.connect(this.compressor);

    const note = (freqs: number[], start: number, dur: number, vol = 0.22) => {
      for (const f of freqs) {
        for (const detune of [-6, 6]) {
          const osc = ctx.createOscillator();
          osc.type = 'sawtooth';
          osc.frequency.value = f;
          osc.detune.value = detune;
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.Q.value = 1.2;
          lp.frequency.setValueAtTime(600, t0 + start);
          lp.frequency.linearRampToValueAtTime(2600, t0 + start + 0.08);
          lp.frequency.exponentialRampToValueAtTime(1400, t0 + start + dur);
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.0001, t0 + start);
          g.gain.exponentialRampToValueAtTime(vol / freqs.length, t0 + start + 0.04);
          g.gain.setValueAtTime(vol / freqs.length, t0 + start + dur * 0.75);
          g.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur);
          osc.connect(lp).connect(g).connect(bus);
          osc.start(t0 + start);
          osc.stop(t0 + start + dur + 0.05);
        }
      }
    };
    // C major fanfare: G-C-E-G ... C chord, ending on a big C major chord.
    const C4 = 261.63, E4 = 329.63, G4 = 392.0, C5 = 523.25, E5 = 659.25, G5 = 783.99, A4 = 440.0, F4 = 349.23;
    note([G4], 0.0, 0.18);
    note([C5], 0.2, 0.18);
    note([E5], 0.4, 0.18);
    note([G5], 0.6, 0.5);
    note([E5], 1.12, 0.16);
    note([G5], 1.3, 0.9);
    note([F4, A4, C5], 2.3, 0.45, 0.28);
    note([G4, C5, E5], 2.8, 0.45, 0.28);
    note([C4, E4, G4, C5, E5, G5], 3.3, 2.2, 0.34);

    // Crowd cheer: band-passed noise swelling in and out.
    if (this.noiseBuffer) {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.loop = true;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1500;
      bp.Q.value = 0.6;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.16, t0 + 1.2);
      g.gain.setValueAtTime(0.16, t0 + 4.5);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 8.5);
      src.connect(bp).connect(g).connect(bus);
      src.start(t0);
      src.stop(t0 + 8.6);
    }
  }

  /** Switch the player's engine sound off (in the garage) and back on. */
  setEngineOff(off: boolean): void {
    this.engineOff = off;
    if (this.engineLevel && this.ctx) this.engineLevel.gain.setTargetAtTime(off ? 0 : 1, this.ctx.currentTime, 0.08);
  }

  /** Rising sparkle for a surprise package. */
  playPrizeChime(): void {
    if (!this.ctx || !this.compressor) return;
    const t0 = this.ctx.currentTime + 1.15; // as the prize pops out
    [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => {
      const osc = this.ctx!.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = f;
      const g = this.ctx!.createGain();
      const t = t0 + i * 0.08;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.28, t + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      osc.connect(g).connect(this.compressor!);
      osc.start(t);
      osc.stop(t + 0.55);
    });
  }

  /** Sound a garage horn (null: none chosen yet). A new toot cuts off the previous one. */
  playHorn(id: string | null): void {
    if (!id || !this.ctx || !this.compressor) return;
    this.horn?.stop();
    this.horn = playHorn(this.ctx, this.compressor, id);
  }

  /** Short firework crackle. */
  playFireworkPop(): void {
    if (!this.ctx || !this.compressor || !this.noiseBuffer) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.playbackRate.value = 0.6 + Math.random() * 0.5;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900 + Math.random() * 1200;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.22, t0);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.45);
    src.connect(lp).connect(g).connect(this.compressor);
    src.start(t0, Math.random() * 0.5);
    src.stop(t0 + 0.5);
  }

  /** Spatial engine sound for the nearest AI rivals (pass listener null to silence them). */
  updateOpponents(sources: OpponentSoundSource[], listener: SoundListener | null): void {
    this.opponentVoices?.update(sources, listener);
  }

  /** Rival ids currently given a voice (QA). */
  getOpponentVoiceAssignment(): Array<string | null> {
    return this.opponentVoices?.getAssignment() ?? [];
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.muted ? 0 : this.masterVolume, this.ctx.currentTime, 0.03);
    }
    return this.muted;
  }

  isMuted(): boolean {
    return this.muted;
  }
}
