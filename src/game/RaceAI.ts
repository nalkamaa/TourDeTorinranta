import * as THREE from 'three';
import { CarInput, HandlingMode, PorschePhysics, brakeGripScale, tractionScale } from './PorschePhysics';
import { TrackSpline } from './TrackSpline';

/** Signed shortest distance from s0 to s1 on a closed loop of length L (range -L/2..L/2). */
export function wrapDelta(s1: number, s0: number, totalLength: number): number {
  let d = (s1 - s0) % totalLength;
  if (d > totalLength * 0.5) d -= totalLength;
  else if (d < -totalLength * 0.5) d += totalLength;
  return d;
}

/** Snapshot of another car, as seen by an AI driver for traffic awareness. */
export interface TrafficCar {
  id: string;
  s: number; // track distance (m)
  lateral: number; // lateral offset (m, + right)
  speedMs: number;
}

export interface DriverPersonality {
  /** Fraction of the theoretical speed profile this driver targets (0.8 .. 1.0). */
  skill: number;
  /** Preferred lateral bias (m, + right) added on top of the racing line. */
  laneBias: number;
  /** 0..1 — how readily the driver commits to an overtake instead of tucking in behind. */
  aggression: number;
  /** Seed for deterministic small pace variation lap to lap. */
  seed: number;
}

/** Driving style shared by every AI car for a given handling mode. */
export function handlingPaceScale(mode: HandlingMode): number {
  // Easy (Kids): opponents leave room to win; Track: opponents push to the limit.
  if (mode === 'easy') return 0.87;
  if (mode === 'sport') return 0.965;
  return 1.0;
}

/** Inverse of the physics analog-stick steering curve: y = sign(x)·(0.55|x| + 0.45|x|^2.1). */
export function invertAnalogSteerCurve(y: number): number {
  const target = THREE.MathUtils.clamp(Math.abs(y), 0, 1);
  if (target <= 0) return 0;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) * 0.5;
    const v = 0.55 * mid + 0.45 * Math.pow(mid, 2.1);
    if (v < target) lo = mid;
    else hi = mid;
  }
  return Math.sign(y) * (lo + hi) * 0.5;
}

function smoothedCurvatures(track: TrackSpline, radius: number): number[] {
  const n = track.count;
  const out = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    let w = 0;
    for (let k = -radius; k <= radius; k++) {
      const weight = radius + 1 - Math.abs(k);
      acc += track.curvatures[(i + k + n) % n] * weight;
      w += weight;
    }
    out[i] = acc / w;
  }
  return out;
}

function segmentLength(track: TrackSpline, i: number): number {
  const next = (i + 1) % track.count;
  const s0 = track.distances[i];
  const s1 = track.distances[next];
  return s1 >= s0 ? s1 - s0 : track.totalLength - s0 + s1;
}

/**
 * Racing line as a lateral offset per track point: swing toward the inside at the apex of each
 * corner and back out on the exits. Offsets are clamped to stay `margin` metres from the barriers.
 */
export function buildRacingLine(track: TrackSpline, margin = 1.7): number[] {
  const n = track.count;
  const curv = smoothedCurvatures(track, 3);
  const maxOff = Math.max(0, track.halfWidth - margin);
  const raw = curv.map((c) => {
    // Left turn (c > 0) -> inside is to the left (negative lateral).
    const pull = THREE.MathUtils.clamp(Math.abs(c) * 75, 0, 1) * maxOff;
    return -Math.sign(c) * pull;
  });
  // Wide smoothing turns step changes into gradual outside-inside-outside sweeps.
  const out = new Array<number>(n).fill(0);
  const r = 6;
  for (let i = 0; i < n; i++) {
    let acc = 0;
    let w = 0;
    for (let k = -r; k <= r; k++) {
      const weight = r + 1 - Math.abs(k);
      acc += raw[(i + k + n) % n] * weight;
      w += weight;
    }
    out[i] = THREE.MathUtils.clamp(acc / w, -maxOff, maxOff);
  }
  return out;
}

/**
 * Theoretical maximum speed (m/s) per track point for a physics car in the given mode:
 * lateral grip limit in corners, then forward (acceleration) and backward (braking) passes.
 */
export function buildSpeedProfile(track: TrackSpline, car: PorschePhysics, gripMargin = 0.9): number[] {
  const n = track.count;
  const isEasy = car.handlingMode === 'easy';
  const topSpeed = isEasy ? car.easyTopSpeedMs - 0.5 : 64.0;
  const accelBase = (isEasy ? 9.8 : 13.4) * tractionScale(car.surfaceGrip);
  const topRef = isEasy ? car.easyTopSpeedMs : 65.0;
  const brakeDecel = (isEasy ? 12.5 : 16.0) * brakeGripScale(car.surfaceGrip);
  const curv = smoothedCurvatures(track, 2);

  const v = new Array<number>(n).fill(topSpeed);
  for (let i = 0; i < n; i++) {
    const k = Math.max(Math.abs(curv[i]), 1e-4);
    // Fixed-point solve: v^2 * k = aLat(v)
    let guess = topSpeed;
    for (let it = 0; it < 6; it++) {
      const aLat = car.getPeakLateralAccel(guess) * gripMargin;
      guess = Math.min(topSpeed, Math.sqrt(aLat / k));
    }
    v[i] = Math.max(9, guess);
  }

  for (let pass = 0; pass < 2; pass++) {
    // Forward: limited by available acceleration.
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const ds = segmentLength(track, i);
      const a = Math.max(0.5, accelBase * (1 - 0.56 * Math.min(1, v[i] / topRef)) - 0.00112 * v[i] * v[i] - 0.32);
      v[next] = Math.min(v[next], Math.sqrt(v[i] * v[i] + 2 * a * ds));
    }
    // Backward: limited by braking.
    for (let i = n - 1; i >= 0; i--) {
      const next = (i + 1) % n;
      const ds = segmentLength(track, i);
      v[i] = Math.min(v[i], Math.sqrt(v[next] * v[next] + 2 * brakeDecel * ds));
    }
  }
  return v;
}

export interface AIDebugState {
  targetSpeedMs: number;
  targetLateral: number;
  mode: 'line' | 'follow' | 'overtake' | 'recover';
}

/**
 * AI racing driver. Produces ordinary CarInput for a PorschePhysics car, so opponents drive the
 * exact same simulated 911 GT3 as the player (same grip, assists, PDK and barrier physics).
 */
export class AIDriver {
  /** Extra pace multiplier set by the race director (handling mode, gentle Easy-mode catch-up). */
  paceScale = 1.0;
  readonly debug: AIDebugState = { targetSpeedMs: 0, targetLateral: 0, mode: 'line' };

  private profile: number[] = [];
  private profileMode: HandlingMode | null = null;
  private profileTopSpeed = 0;
  private profileGrip = 1;
  private line: number[];
  private targetLateral = 0;
  private stuckTimer = 0;
  private lapPhase = 0;
  private track: TrackSpline;

  constructor(
    readonly id: string,
    track: TrackSpline,
    readonly car: PorschePhysics,
    readonly personality: DriverPersonality,
    racingLine?: number[]
  ) {
    this.track = track;
    this.line = racingLine ?? buildRacingLine(track);
    this.lapPhase = (personality.seed % 1000) / 1000;
  }

  /** Follow another direction of the circuit with its own racing line (the speed profile is rebuilt). */
  setTrack(track: TrackSpline, racingLine: number[]): void {
    this.track = track;
    this.line = racingLine;
    this.profile = [];
    this.profileMode = null;
  }

  reset(): void {
    this.stuckTimer = 0;
    this.targetLateral = this.car.trackSample.lateralOffset;
    this.ensureProfile();
  }

  private ensureProfile(): void {
    if (
      this.profileMode !== this.car.handlingMode ||
      this.profileTopSpeed !== this.car.easyTopSpeedMs ||
      this.profileGrip !== this.car.surfaceGrip ||
      this.profile.length !== this.track.count
    ) {
      this.profile = buildSpeedProfile(this.track, this.car);
      this.profileMode = this.car.handlingMode;
      this.profileTopSpeed = this.car.easyTopSpeedMs;
      this.profileGrip = this.car.surfaceGrip;
    }
  }

  /** Sample a per-point array at track distance s with linear interpolation. */
  private sampleAt(arr: number[], s: number): number {
    const L = this.track.totalLength;
    const sm = ((s % L) + L) % L;
    const d = this.track.distances;
    // Points are near-uniform: estimate the index and walk to the exact segment.
    const n = this.track.count;
    let i = Math.min(n - 1, Math.floor((sm / L) * n));
    while (i > 0 && d[i] > sm) i--;
    while (i < n - 1 && d[i + 1] <= sm) i++;
    const next = (i + 1) % n;
    const s0 = d[i];
    const s1 = next === 0 ? L : d[next];
    const f = THREE.MathUtils.clamp((sm - s0) / Math.max(1e-4, s1 - s0), 0, 1);
    return THREE.MathUtils.lerp(arr[i], arr[next], f);
  }

  /** World-space point at track distance s with lateral offset. */
  private pointAt(s: number, lateral: number, out: THREE.Vector3): THREE.Vector3 {
    const L = this.track.totalLength;
    const sm = ((s % L) + L) % L;
    const n = this.track.count;
    const d = this.track.distances;
    let i = Math.min(n - 1, Math.floor((sm / L) * n));
    while (i > 0 && d[i] > sm) i--;
    while (i < n - 1 && d[i + 1] <= sm) i++;
    const next = (i + 1) % n;
    const s0 = d[i];
    const s1 = next === 0 ? L : d[next];
    const f = THREE.MathUtils.clamp((sm - s0) / Math.max(1e-4, s1 - s0), 0, 1);
    const a = this.track.points[i];
    const b = this.track.points[next];
    const ra = this.track.rights[i];
    const rb = this.track.rights[next];
    const rx = THREE.MathUtils.lerp(ra.x, rb.x, f);
    const rz = THREE.MathUtils.lerp(ra.z, rb.z, f);
    const rl = Math.hypot(rx, rz) || 1;
    out.set(
      THREE.MathUtils.lerp(a.x, b.x, f) + (rx / rl) * lateral,
      0,
      THREE.MathUtils.lerp(a.z, b.z, f) + (rz / rl) * lateral
    );
    return out;
  }

  private readonly tmpTarget = new THREE.Vector3();

  /**
   * Decide this frame's controls.
   * @param traffic every other car on track (player included)
   * @param raceTime seconds since the start (for gentle lap-to-lap pace variation)
   */
  computeInput(dt: number, traffic: TrafficCar[], raceTime: number): CarInput {
    this.ensureProfile();
    const car = this.car;
    const sample = car.trackSample;
    const L = this.track.totalLength;
    const s = sample.s;
    const lat = sample.lateralOffset;
    const fwdX = -Math.sin(car.simHeading);
    const fwdZ = -Math.cos(car.simHeading);
    const vLong = car.velocity.x * fwdX + car.velocity.z * fwdZ;
    const speed = Math.max(0, vLong);
    const maxOff = Math.max(0.5, this.track.halfWidth - 1.6);

    // --- Pace target -------------------------------------------------------------
    const variation = 1 + 0.012 * Math.sin(raceTime * 0.21 + this.lapPhase * Math.PI * 2);
    const pace = THREE.MathUtils.clamp(this.personality.skill * this.paceScale * variation, 0.6, 1.2);
    // Look a little ahead so braking starts on time even with pedal/actuator lag.
    const brakeLook = speed * 0.35;
    let targetSpeed = Math.min(this.sampleAt(this.profile, s), this.sampleAt(this.profile, s + brakeLook)) * pace;

    // --- Traffic awareness ----------------------------------------------------------
    let desiredLat = THREE.MathUtils.clamp(this.sampleAt(this.line, s + 8) + this.personality.laneBias, -maxOff, maxOff);
    let mode: AIDebugState['mode'] = 'line';
    let closestAhead: TrafficCar | null = null;
    let closestGap = Infinity;
    for (const other of traffic) {
      if (other.id === this.id) continue;
      const gap = wrapDelta(other.s, s, L);
      const latDiff = other.lateral - lat;
      // Alongside: keep at least one car width of daylight.
      if (Math.abs(gap) < 5.2 && Math.abs(latDiff) < 2.6) {
        const away = latDiff >= 0 ? -1 : 1;
        desiredLat = THREE.MathUtils.clamp(other.lateral + away * 2.6, -maxOff, maxOff);
        mode = 'overtake';
      }
      if (gap > 0 && gap < closestGap && Math.abs(latDiff) < 2.3) {
        closestGap = gap;
        closestAhead = other;
      }
    }

    if (closestAhead && closestGap < 34) {
      const closing = speed - closestAhead.speedMs;
      const wantsPass = closing > 0.8 || (closestGap < 14 && targetSpeed > closestAhead.speedMs + 1);
      const leftRoom = closestAhead.lateral + maxOff; // room to its left
      const rightRoom = maxOff - closestAhead.lateral; // room to its right
      const passSide = rightRoom >= leftRoom ? 1 : -1;
      const room = passSide > 0 ? rightRoom : leftRoom;
      if (wantsPass && room > 2.5 && this.personality.aggression > 0.15) {
        desiredLat = THREE.MathUtils.clamp(closestAhead.lateral + passSide * 2.8, -maxOff, maxOff);
        mode = 'overtake';
      } else {
        mode = 'follow';
      }
      // Never ram from behind: cap speed so the gap stays above ~7 m.
      const safeGap = 7.0;
      const followSpeed = closestAhead.speedMs + (closestGap - safeGap) * 0.55;
      if (mode === 'follow' || closestGap < 12) {
        targetSpeed = Math.min(targetSpeed, Math.max(0, followSpeed));
      }
    }

    // Smooth lateral target so line changes look deliberate, not twitchy.
    const latRate = mode === 'overtake' ? 2.4 : 1.4; // m/s of lateral target drift
    const dLat = desiredLat - this.targetLateral;
    this.targetLateral += THREE.MathUtils.clamp(dLat, -latRate * dt, latRate * dt);

    // --- Stuck recovery (jammed in a barrier, spun, or driving backwards) -------------
    const trackYaw = Math.atan2(-sample.tangent.x, -sample.tangent.z);
    const headingErr = Math.atan2(Math.sin(trackYaw - car.simHeading), Math.cos(trackYaw - car.simHeading));
    if (speed < 2.0 || Math.abs(headingErr) > 1.6) this.stuckTimer += dt;
    else this.stuckTimer = Math.max(0, this.stuckTimer - dt * 2);
    if (this.stuckTimer > 2.5) {
      car.resetToNearestTrack();
      this.stuckTimer = 0;
      this.targetLateral = 0;
      mode = 'recover';
    }

    // --- Pure-pursuit steering ---------------------------------------------------------
    const lookahead = THREE.MathUtils.clamp(5.5 + speed * 0.42, 7, 30);
    const target = this.pointAt(s + lookahead, this.targetLateral, this.tmpTarget);
    const dx = target.x - car.simPos.x;
    const dz = target.z - car.simPos.z;
    const rightX = Math.cos(car.simHeading);
    const rightZ = -Math.sin(car.simHeading);
    const localFwd = dx * fwdX + dz * fwdZ;
    const localRight = dx * rightX + dz * rightZ;
    const alpha = Math.atan2(-localRight, Math.max(0.5, localFwd)); // + = target to the left
    const ld = Math.max(4, Math.hypot(dx, dz));
    const wheelAngle = Math.atan((2 * car.wheelbaseM * Math.sin(alpha)) / ld);
    const steerLimit = car.getAnalogSteerLimit(speed);
    const steer = invertAnalogSteerCurve(THREE.MathUtils.clamp(wheelAngle / steerLimit, -1, 1));

    // --- Throttle / brake -------------------------------------------------------------
    const err = targetSpeed - speed;
    let throttle = 0;
    let brake = 0;
    if (err > 0) {
      throttle = THREE.MathUtils.clamp(0.35 + err * 0.35, 0, 1);
    } else if (err < -0.9 && speed > 1.5) {
      // (Below walking pace just lift: holding the brake at a standstill would engage reverse.)
      brake = THREE.MathUtils.clamp((-err - 0.9) * 0.22, 0, 1);
    } else {
      throttle = THREE.MathUtils.clamp(0.25 + err * 0.25, 0, 0.3);
    }
    // Don't floor it while the rear is stepping out.
    if (Math.abs(car.slipAngleDeg) > 7) throttle *= 0.6;

    this.debug.targetSpeedMs = targetSpeed;
    this.debug.targetLateral = this.targetLateral;
    this.debug.mode = mode;

    return { throttle, brake, steer, handbrake: false, isAnalog: true };
  }
}
