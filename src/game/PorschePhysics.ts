import * as THREE from 'three';
import { TrackSample, TrackSpline } from './TrackSpline';

export type HandlingMode = 'easy' | 'sport' | 'track';

/** Default Easy (Kids) top speed: 40.5 m/s ~ 146 km/h. */
export const EASY_TOP_SPEED_MS = 40.5;
/** Tyre-road friction scale on packed snow / ice (winter preset). 1.0 = dry asphalt. */
export const WINTER_GRIP = 0.72;
export type InputSource = 'keyboard' | 'wheel';

export interface CarInput {
  throttle: number; // 0..1
  brake: number; // 0..1
  steer: number; // -1 (right) .. +1 (left)
  handbrake: boolean;
  isAnalog?: boolean; // true when coming from analog device (wheel / stick)
  inputSource?: InputSource; // 'keyboard' | 'wheel'
}

export interface CarTelemetry {
  speedKmh: number;
  speedMs: number;
  rpm: number;
  gear: number;
  braking: boolean;
  tireSlip: number;
  trackSample: TrackSample;
  yawRateDeg: number;
  slipAngleDeg: number;
  lateralG: number;
  longG: number;
  steerInput: number;
  steerAngleDeg: number;
  escActive: boolean;
  wallContact: boolean;
  wallHits: number;
  wallImpact: number;
  handlingMode: HandlingMode;
}

const GRAVITY = 9.81;
/** 911 body footprint for barrier checks (approx. 4.57 m x 1.85 m). */
const FOOTPRINT_HALF_LENGTH = 2.28;
const FOOTPRINT_HALF_WIDTH = 0.925;
/** Corners may touch this far short of the barrier line, so an aligned car is unaffected. */
const FOOTPRINT_BARRIER_MARGIN = 0.05;

/**
 * C1-continuous Pacejka-inspired lateral tire grip curve.
 * Rises smoothly to peakGrip at |alpha| = peakAlpha, then eases gently
 * to slideRatio * peakGrip so breakaway is progressive and catchable.
 */
function evalTireLateralForce(
  alpha: number,
  peakAlpha: number,
  peakForce: number,
  slideRatio: number
): number {
  const absAlpha = Math.abs(alpha);
  if (absAlpha < 1e-6) return 0;
  const x = absAlpha / peakAlpha;
  let norm: number;
  if (x <= 1.0) {
    norm = Math.sin(x * (Math.PI * 0.5));
  } else {
    const excess = x - 1.0;
    norm = slideRatio + (1.0 - slideRatio) * Math.exp(-0.42 * excess * excess);
  }
  return Math.sign(alpha) * norm * peakForce;
}

/** Drive force available on a surface: snow tyres still find ~70 % traction on packed snow. */
export function tractionScale(grip: number): number {
  return THREE.MathUtils.clamp(0.25 + 0.75 * grip, 0.3, 1);
}

/** ABS braking on a surface: stopping falls off a little faster than cornering grip. */
export function brakeGripScale(grip: number): number {
  return THREE.MathUtils.clamp(grip * grip * 0.35 + grip * 0.65, 0.3, 1);
}

function shortAngleDiff(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

export class PorschePhysics {
  // Public interpolated render pose (jitter-free at 60/120/144Hz)
  readonly position = new THREE.Vector3();
  readonly velocity = new THREE.Vector3();
  yaw = 0;
  yawRate = 0;

  // Visual body attitude & steering
  pitch = 0;
  roll = 0;
  steerAngle = 0; // front wheel angle in radians (+ left, - right)
  steerInput = 0; // filtered normalized driver steering (-1..+1)
  wheelSpin = 0;

  // Drivetrain & telemetry state
  rpm = 1200;
  gear = 1;
  tireSlip = 0;
  braking = false;
  lateralG = 0;
  longG = 0;
  slipAngleDeg = 0;
  escActive = false;
  wallContact = false;
  wallHits = 0;
  wallImpact = 0;
  handlingMode: HandlingMode = 'easy';
  /** Easy (Kids) top speed (m/s). Raised by later Kids Cup levels so faster rivals stay beatable. */
  easyTopSpeedMs = EASY_TOP_SPEED_MS;
  /**
   * Road surface grip (1 = dry asphalt, WINTER_GRIP = packed snow). Scales tyre friction, braking,
   * traction and the steering envelope, so AI speed profiles and the Easy corner assist follow it.
   */
  surfaceGrip = 1.0;

  /** 0 on dry asphalt .. 1 on full winter snow (drives the extra slide character on snow). */
  get snowFactor(): number {
    return THREE.MathUtils.clamp((1 - this.surfaceGrip) / (1 - WINTER_GRIP), 0, 1);
  }

  /**
   * Drift Academy handling: null = normal racing physics; otherwise the drift-assist strength,
   * 0 (Pro: raw, catch it yourself) .. 1 (Kids: auto counter-steer and a firm spin limiter).
   */
  driftAssist: number | null = null;

  // Exact physics simulation state for fixed-step interpolation
  private readonly simPosition = new THREE.Vector3();
  private readonly prevPosition = new THREE.Vector3();
  private simYaw = 0;
  private prevYaw = 0;

  // Smooth pedal & assist states
  private smoothThrottle = 0;
  private smoothBrake = 0;
  private stopHoldTimer = 0;
  private wallHitCooldown = 0;
  private prevLongAccel = 0;
  private prevGear = 1;
  private shiftBlipTimer = 0;
  private rearWheelspin = 0; // Drift Academy: 0..1 rear tyres spinning under power
  private prevBeta: number | null = null; // Drift Academy: body slip angle of the previous step

  private trackHintIdx = 0;
  private lastSample: TrackSample;
  private accumulator = 0;
  private readonly fixedDt = 1 / 120;

  // 992 Porsche 911 GT3 physical parameters
  private readonly mass = 1435;
  private readonly lf = 1.32; // CG to front axle (46.3% front weight)
  private readonly lr = 1.14; // CG to rear axle (53.7% rear weight)
  private readonly wheelbase = 2.46; // lf + lr
  private readonly cgHeight = 0.44;
  private readonly iz = 2180; // yaw inertia (kg*m^2)
  private readonly wheelRadius = 0.34;
  private readonly gearTopSpeeds = [17.8, 27.5, 37.5, 47.5, 57.5, 67.5];

  private track: TrackSpline;

  constructor(track: TrackSpline) {
    this.track = track;
    this.lastSample = this.track.projectPoint(new THREE.Vector3(), 0);
    this.resetToStart();
  }

  /** Drive on another line through the same circuit (e.g. the reverse direction). Place the car after. */
  setTrack(track: TrackSpline): void {
    this.track = track;
    this.trackHintIdx = 0;
    this.lastSample = this.track.projectPoint(this.simPosition, 0);
  }

  get maxLateralOffset(): number {
    return this.track.halfWidth - 1.02;
  }

  setHandlingMode(mode: HandlingMode): HandlingMode {
    this.handlingMode = mode;
    return this.handlingMode;
  }

  toggleHandlingMode(): HandlingMode {
    if (this.handlingMode === 'easy') {
      this.handlingMode = 'sport';
    } else if (this.handlingMode === 'sport') {
      this.handlingMode = 'track';
    } else {
      this.handlingMode = 'easy';
    }
    return this.handlingMode;
  }

  getHandlingLabel(): string {
    if (this.handlingMode === 'easy') return 'Easy (Kids)';
    if (this.handlingMode === 'sport') return 'GT3 Sport';
    return 'GT3 Track';
  }

  resetTelemetryCounters(): void {
    this.wallHits = 0;
    this.wallContact = false;
    this.wallImpact = 0;
    this.wallHitCooldown = 0;
  }

  private clearDynamicState(sample: TrackSample): void {
    this.velocity.set(0, 0, 0);
    this.yawRate = 0;
    this.pitch = 0;
    this.roll = 0;
    this.steerAngle = 0;
    this.steerInput = 0;
    this.smoothThrottle = 0;
    this.smoothBrake = 0;
    this.stopHoldTimer = 0;
    this.rpm = 1200;
    this.gear = 1;
    this.prevGear = 1;
    this.shiftBlipTimer = 0;
    this.rearWheelspin = 0;
    this.prevBeta = null;
    this.tireSlip = 0;
    this.braking = false;
    this.lateralG = 0;
    this.longG = 0;
    this.prevLongAccel = 0;
    this.slipAngleDeg = 0;
    this.escActive = false;
    this.wallContact = false;
    this.wallImpact = 0;
    this.wallHitCooldown = 0;
    this.accumulator = 0;
    this.trackHintIdx = sample.index;
    this.lastSample = sample;
  }

  private syncRenderPose(): void {
    this.prevPosition.copy(this.simPosition);
    this.position.copy(this.simPosition);
    this.prevYaw = this.simYaw;
    this.yaw = this.simYaw;
  }

  resetToStart(): void {
    this.resetToGrid(7.0, 0);
  }

  /**
   * Place the car stationary on the starting grid: `backM` metres behind the start/finish line,
   * `lateralM` metres to the right (+) or left (-) of the centerline, facing race direction.
   */
  resetToGrid(backM: number, lateralM = 0): void {
    const startPt = this.track.points[0];
    const tang = this.track.tangents[0];
    const right = this.track.rights[0];
    const lat = THREE.MathUtils.clamp(lateralM, -this.maxLateralOffset, this.maxLateralOffset);
    this.simPosition.copy(startPt).addScaledVector(tang, -backM).addScaledVector(right, lat);
    this.simYaw = Math.atan2(-tang.x, -tang.z);
    this.wheelSpin = 0;
    this.wallHits = 0;
    const sample = this.track.projectPoint(this.simPosition, 0);
    this.simPosition.y = sample.elevation;
    this.syncRenderPose();
    this.clearDynamicState(sample);
  }

  resetToNearestTrack(): void {
    const sample = this.track.projectPoint(this.simPosition, this.trackHintIdx);
    this.simPosition.copy(sample.center);
    this.simPosition.y = sample.elevation;
    this.simYaw = Math.atan2(-sample.tangent.x, -sample.tangent.z);
    this.syncRenderPose();
    this.clearDynamicState(sample);
  }

  teleportToTrackIndex(idx: number): TrackSample {
    return this.setPose(idx, 0, 0, 0);
  }

  /**
   * Deterministically place the car at a track index with optional lateral offset (m),
   * yaw offset relative to track tangent (rad, + left), and forward speed (m/s).
   */
  setPose(idx: number, lateralOffset = 0, yawOffsetRad = 0, speedMs = 0): TrackSample {
    const safeIdx = ((Math.round(idx) % this.track.count) + this.track.count) % this.track.count;
    const pt = this.track.points[safeIdx];
    const tang = this.track.tangents[safeIdx];
    const right = this.track.rights[safeIdx];
    const clampedLat = THREE.MathUtils.clamp(lateralOffset, -this.maxLateralOffset, this.maxLateralOffset);

    this.simPosition.copy(pt).addScaledVector(right, clampedLat);
    this.simYaw = Math.atan2(-tang.x, -tang.z) + yawOffsetRad;

    const sample = this.track.projectPoint(this.simPosition, safeIdx);
    this.simPosition.y = sample.elevation;
    this.syncRenderPose();
    this.clearDynamicState(sample);

    if (Math.abs(speedMs) > 0.01) {
      this.setSpeedMs(speedMs);
    }
    return this.lastSample;
  }

  setSpeedMs(speedMs: number): void {
    const clamped = THREE.MathUtils.clamp(speedMs, -15.0, 65.0);
    const fwdX = -Math.sin(this.simYaw);
    const fwdZ = -Math.cos(this.simYaw);
    this.velocity.set(fwdX * clamped, 0, fwdZ * clamped);
    this.yawRate = 0;
    this.updateGearAndRpm(Math.abs(clamped), clamped < -0.5, 0, 0.016);
  }

  step(frameDt: number, input: CarInput, controlsEnabled: boolean): CarTelemetry {
    const clampedDt = Math.min(Math.max(frameDt, 0), 0.08);

    if (!controlsEnabled) {
      this.accumulator = 0;
      this.velocity.set(0, 0, 0);
      this.yawRate = 0;
      this.steerInput = THREE.MathUtils.lerp(this.steerInput, 0, 1 - Math.exp(-10 * clampedDt));
      this.steerAngle = THREE.MathUtils.lerp(this.steerAngle, 0, 1 - Math.exp(-10 * clampedDt));
      this.rpm = THREE.MathUtils.lerp(this.rpm, 1200 + input.throttle * 2600, 1 - Math.exp(-10 * clampedDt));
      this.gear = 1;
      this.braking = false;
      this.tireSlip = 0;
      this.lateralG = 0;
      this.longG = 0;
      this.slipAngleDeg = 0;
      this.escActive = false;
      this.wallContact = false;
      this.wallImpact = Math.max(0, this.wallImpact - clampedDt * 3.5);
      this.pitch = THREE.MathUtils.lerp(this.pitch, 0, 1 - Math.exp(-8 * clampedDt));
      this.roll = THREE.MathUtils.lerp(this.roll, 0, 1 - Math.exp(-8 * clampedDt));
      this.syncRenderPose();
      return this.buildTelemetry();
    }

    this.accumulator += clampedDt;
    while (this.accumulator >= this.fixedDt) {
      this.prevPosition.copy(this.simPosition);
      this.prevYaw = this.simYaw;
      this.integrate(this.fixedDt, input);
      this.accumulator -= this.fixedDt;
    }

    // Smooth sub-frame interpolation eliminates 60Hz/144Hz beat jitter
    const alpha = THREE.MathUtils.clamp(this.accumulator / this.fixedDt, 0, 1);
    this.position.lerpVectors(this.prevPosition, this.simPosition, alpha);
    this.yaw = this.prevYaw + shortAngleDiff(this.prevYaw, this.simYaw) * alpha;

    return this.buildTelemetry();
  }

  getForwardVector(out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
  }

  getRightVector(out = new THREE.Vector3()): THREE.Vector3 {
    return out.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
  }

  /**
   * Speed-sensitive steering envelope: the front-wheel angle that full steering lock maps to,
   * plus the peak lateral acceleration it is tuned to deliver at this speed.
   */
  private computeSteerEnvelope(speed: number, isWheel: boolean): { maxSteerAngle: number; targetPeakLatAccel: number } {
    const isEasy = this.handlingMode === 'easy';
    const isSport = this.handlingMode === 'sport';
    const speedTaper = THREE.MathUtils.smoothstep(speed, 24, 62);
    const lowSpeedLatG = isEasy ? 2.26 : (isWheel ? (isSport ? 2.16 : 2.22) : isSport ? 2.12 : 2.18);
    const highSpeedLatG = isEasy ? 1.30 : (isWheel ? (isSport ? 1.12 : 1.24) : isSport ? 1.02 : 1.15);
    const targetPeakLatG = THREE.MathUtils.lerp(lowSpeedLatG, highSpeedLatG, speedTaper);
    const targetPeakLatAccel = targetPeakLatG * GRAVITY * this.surfaceGrip;
    const ackermannAngle = Math.atan((this.wheelbase * targetPeakLatAccel) / Math.max(speed * speed, 18));
    const slipAllowance = THREE.MathUtils.lerp(
      isEasy ? 0.160 : (isWheel ? 0.155 : 0.145),
      isEasy ? 0.070 : (isWheel ? (isSport ? 0.052 : 0.060) : isSport ? 0.042 : 0.050),
      speedTaper
    );
    const maxSteerAngle = THREE.MathUtils.clamp(ackermannAngle + slipAllowance, isWheel ? 0.052 : 0.046, 0.56);
    return { maxSteerAngle, targetPeakLatAccel };
  }

  /** Front-wheel angle (rad) reached at full analog (stick / AI) steering for the given speed. */
  getAnalogSteerLimit(speedMs: number): number {
    return this.computeSteerEnvelope(Math.abs(speedMs), false).maxSteerAngle;
  }

  /** Peak lateral acceleration (m/s^2) the steering envelope targets at this speed. */
  getPeakLateralAccel(speedMs: number): number {
    return this.computeSteerEnvelope(Math.abs(speedMs), false).targetPeakLatAccel;
  }

  /** Physics wheelbase (m), used by AI pure-pursuit steering. */
  get wheelbaseM(): number {
    return this.wheelbase;
  }

  /** Latest fixed-step track projection of the simulated car. */
  get trackSample(): TrackSample {
    return this.lastSample;
  }

  /** Exact (non-interpolated) simulation position, used for car-to-car contact. */
  get simPos(): Readonly<THREE.Vector3> {
    return this.simPosition;
  }

  /** Exact (non-interpolated) simulation yaw. */
  get simHeading(): number {
    return this.simYaw;
  }

  /**
   * Apply a car-to-car contact response: positional separation (m), velocity change (m/s),
   * yaw-rate change (rad/s) and a 0..1 impact strength for camera shake / telemetry.
   * The push is applied to simulated, previous and rendered poses alike so it never jitters.
   */
  applyContact(pushX: number, pushZ: number, dvX: number, dvZ: number, dYawRate: number, impact: number): void {
    this.simPosition.x += pushX;
    this.simPosition.z += pushZ;
    this.prevPosition.x += pushX;
    this.prevPosition.z += pushZ;
    this.position.x += pushX;
    this.position.z += pushZ;
    this.velocity.x += dvX;
    this.velocity.z += dvZ;
    this.yawRate += dYawRate;
    this.wallImpact = Math.max(this.wallImpact, THREE.MathUtils.clamp(impact, 0, 1));
  }

  private buildTelemetry(): CarTelemetry {
    const speedMs = Math.hypot(this.velocity.x, this.velocity.z);
    return {
      speedKmh: speedMs * 3.6,
      speedMs,
      rpm: this.rpm,
      gear: this.gear,
      braking: this.braking,
      tireSlip: this.tireSlip,
      trackSample: this.lastSample,
      yawRateDeg: THREE.MathUtils.radToDeg(this.yawRate),
      slipAngleDeg: this.slipAngleDeg,
      lateralG: this.lateralG,
      longG: this.longG,
      steerInput: this.steerInput,
      steerAngleDeg: THREE.MathUtils.radToDeg(this.steerAngle),
      escActive: this.escActive,
      wallContact: this.wallContact,
      wallHits: this.wallHits,
      wallImpact: this.wallImpact,
      handlingMode: this.handlingMode,
    };
  }

  private integrate(dt: number, input: CarInput): void {
    if (this.driftAssist !== null) {
      this.integrateDrift(dt, input);
      return;
    }
    const isEasy = this.handlingMode === 'easy';
    const isSport = this.handlingMode === 'sport';

    if (this.wallHitCooldown > 0) this.wallHitCooldown = Math.max(0, this.wallHitCooldown - dt);
    if (this.shiftBlipTimer > 0) this.shiftBlipTimer = Math.max(0, this.shiftBlipTimer - dt);
    this.wallImpact = Math.max(0, this.wallImpact - dt * 3.2);
    this.wallContact = false;

    const fwdX = -Math.sin(this.simYaw);
    const fwdZ = -Math.cos(this.simYaw);
    const rightX = Math.cos(this.simYaw);
    const rightZ = -Math.sin(this.simYaw);

    // 1. Project world velocity into current car body frame (true inertial slip!)
    const vLong = this.velocity.x * fwdX + this.velocity.z * fwdZ;
    const vLat = this.velocity.x * rightX + this.velocity.z * rightZ;
    const speed = Math.hypot(vLong, vLat);
    const absLong = Math.abs(vLong);

    // Chassis body slip angle beta (+ means sliding right relative to nose, i.e., oversteering left)
    const beta = speed > 2.5 ? Math.atan2(vLat, Math.max(absLong, 2.5)) : 0;
    this.slipAngleDeg = THREE.MathUtils.radToDeg(beta);

    // 2. Smooth pedals + progressive keyboard steering OR dedicated AAA 270-deg racing wheel steering
    const { isWheel, rawSteer, curvedSteer } = this.updateDriverInputs(dt, input, speed, isEasy);

    // 3. Physics-based speed-sensitive steering envelope (caps lateral-G cleanly at high speed!)
    const { maxSteerAngle, targetPeakLatAccel } = this.computeSteerEnvelope(speed, isWheel);

    // Smart counter-steer assist:
    let counterSteer = 0;
    const csThreshold = isEasy ? 0.04 : (input.handbrake ? 0.08 : 0.06);
    const betaExcessForCS = Math.max(0, Math.abs(beta) - csThreshold);
    if (vLong > 3.0 && betaExcessForCS > 0) {
      let csGain: number;
      if (isEasy) {
        csGain = input.handbrake ? 0.68 : 0.58;
      } else if (isWheel) {
        csGain = input.handbrake
          ? (isSport ? 0.34 : 0.18)
          : (isSport ? 0.20 : 0.06);
      } else {
        csGain = input.handbrake
          ? (isSport ? 0.62 : 0.48)
          : (isSport ? 0.48 : 0.24);
      }
      counterSteer = THREE.MathUtils.clamp(-Math.sign(beta) * betaExcessForCS * csGain, -0.32, 0.32);
    }

    // Smart Steering / Lane-Keeping Guidance in 'easy' mode:
    let guidanceAngle = 0;
    if (isEasy && vLong > 3.5) {
      const sample = this.lastSample;
      const trackYaw = Math.atan2(-sample.tangent.x, -sample.tangent.z);
      const headingErr = shortAngleDiff(this.simYaw, trackYaw);
      const latFrac = sample.lateralOffset / this.maxLateralOffset;
      const absLatFrac = Math.abs(latFrac);
      const barrierRepulsion = absLatFrac > 0.48
        ? Math.sign(latFrac) * THREE.MathUtils.smoothstep(absLatFrac, 0.48, 0.95) * 0.22
        : 0;
      const rawGuidance = headingErr * 0.42 + barrierRepulsion;
      guidanceAngle = THREE.MathUtils.clamp(rawGuidance, -0.24, 0.24);
    }

    const driverSteerAngle = curvedSteer * maxSteerAngle;
    const targetWheelAngle = THREE.MathUtils.clamp(driverSteerAngle + counterSteer + guidanceAngle, -0.58, 0.58);
    // Steering rack actuator (easy: 24 for wheel, 26 for kb; sport/track: 32 for wheel, 30 for kb)
    const rackRate = isWheel ? (isEasy ? 24 : 32) : (isEasy ? 26 : 30);
    this.steerAngle = THREE.MathUtils.lerp(this.steerAngle, targetWheelAngle, 1 - Math.exp(-rackRate * dt));

    // 4. Longitudinal forces (4.0L Flat-6 + Carbon-Ceramic ABS Brakes + Aero Drag)
    let aDrive = 0;
    this.braking = false;

    // Smart Corner Speed Assist in 'easy' mode
    let cornerAssistBrake = 0;
    let cornerThrottleScale = 1.0;
    if (isEasy) {
      // Snow: look further ahead so the assist starts lifting earlier for the longer braking zones.
      const lookaheadM = Math.max(75, speed * 2.2) / Math.max(0.5, this.surfaceGrip);
      const corner = this.track.getUpcomingCorner(this.trackHintIdx, lookaheadM);
      // On snow even the gentle bends need a lift, so the assist watches those too.
      const assisted =
        corner.severity === 'sharp' || corner.severity === 'medium' || (corner.severity === 'gentle' && this.surfaceGrip < 0.95);
      if (assisted && corner.distanceM <= lookaheadM) {
        // Recommended corner speeds scale with sqrt(grip): v = sqrt(mu * g / k).
        const gripSpeed = Math.sqrt(this.surfaceGrip);
        const targetSpeedMs = (corner.recommendedSpeedKmh * 0.95 * gripSpeed) / 3.6;
        const floorSpeedMs = (corner.recommendedSpeedKmh * 0.85 * gripSpeed) / 3.6;
        if (vLong > targetSpeedMs) {
          const overspeed = vLong - targetSpeedMs;
          const proximity = THREE.MathUtils.clamp(1.0 - corner.distanceM / lookaheadM, 0, 1);
          const overspeedFactor = THREE.MathUtils.clamp(overspeed / 8.0, 0, 1);
          cornerThrottleScale = THREE.MathUtils.clamp(1.0 - proximity * overspeedFactor * 0.85, 0.15, 1.0);

          const maxAutoBrake = 11.0;
          const desiredBrake = maxAutoBrake * proximity * overspeedFactor;
          const maxAllowedBrake = Math.max(0, (vLong - floorSpeedMs) / Math.max(dt, 0.05));
          cornerAssistBrake = Math.min(desiredBrake, maxAllowedBrake);
        }
      }
    }

    if (this.smoothThrottle > 0.01) {
      const topSpeedRef = isEasy ? this.easyTopSpeedMs : 65.0;
      const speedNorm = Math.min(1, Math.max(0, vLong) / topSpeedRef);
      const powerCurve = 1.0 - 0.56 * speedNorm;
      let tcScale = 1.0;
      if (isEasy) {
        if (Math.abs(beta) > 0.06 && vLong > 3) {
          tcScale = THREE.MathUtils.clamp(1.0 - (Math.abs(beta) - 0.06) * 2.5, 0.4, 1.0);
        }
      } else if (isSport && Math.abs(beta) > 0.12 && vLong > 6) {
        tcScale = THREE.MathUtils.clamp(1.0 - (Math.abs(beta) - 0.12) * 1.35, 0.65, 1.0);
      }
      const accelBase = (isEasy ? 9.8 : 13.4) * tractionScale(this.surfaceGrip);
      aDrive += this.smoothThrottle * cornerThrottleScale * accelBase * powerCurve * tcScale;
    }

    if (cornerAssistBrake > 0.2) {
      aDrive -= cornerAssistBrake;
      this.braking = true;
    }

    const stopHoldDuration = isEasy ? 0.55 : 0.14;
    if (this.smoothBrake > 0.01) {
      if (vLong > 0.8) {
        // Carbon-ceramic ABS braking (~2.85g crisp, fade-free stopping power)
        aDrive -= this.smoothBrake * 28.0 * brakeGripScale(this.surfaceGrip);
        this.braking = true;
        this.stopHoldTimer = 0;
      } else if (vLong > -0.25 && this.stopHoldTimer < stopHoldDuration) {
        // Brief hold at 0 km/h before engaging Reverse so stopping doesn't accidentally jolt backward
        aDrive -= Math.sign(vLong) * Math.min(Math.abs(vLong) / dt, 18.0);
        this.braking = true;
        this.stopHoldTimer += dt;
      } else {
        // Reverse gear
        aDrive -= this.smoothBrake * 8.2;
        this.braking = true;
      }
    } else if (cornerAssistBrake <= 0.2) {
      this.stopHoldTimer = 0;
    }

    if (input.handbrake) {
      if (absLong > 0.4) {
        const hbDecel = speed > 21 ? 6.8 : speed > 17 ? 3.8 : 1.5;
        aDrive -= Math.sign(vLong) * hbDecel;
      }
      this.braking = true;
    }

    // Engine braking on lift-off + aerodynamic drag + rolling resistance
    const liftEngineBrake =
      this.smoothThrottle < 0.05 && this.smoothBrake < 0.05 && vLong > 1.0 ? 1.45 : 0;
    const aeroDrag = 0.00112 * vLong * Math.abs(vLong);
    const rollingRes = absLong > 0.05 ? 0.32 * Math.sign(vLong) : 0;
    const aLong = aDrive - aeroDrag - rollingRes - liftEngineBrake;

    // 5. Dynamic Normal Loads (911 GT3 rear-biased balance + aero downforce + anti-dive weight transfer)
    const staticWeight = this.mass * GRAVITY;
    const aeroDownforce = 0.5 * 1.225 * 0.80 * speed * speed;
    const weightTransfer = THREE.MathUtils.clamp(
      (this.prevLongAccel * this.mass * this.cgHeight) / this.wheelbase,
      -0.13 * staticWeight,
      0.13 * staticWeight
    );
    const fzFront = Math.max(
      0.28 * staticWeight,
      staticWeight * (this.lr / this.wheelbase) + aeroDownforce * 0.42 - weightTransfer
    );
    const fzRear = Math.max(
      0.38 * staticWeight,
      staticWeight * (this.lf / this.wheelbase) + aeroDownforce * 0.58 + weightTransfer
    );

    // 6. Lateral Tire-Slip Bicycle Dynamics (with smooth low-speed/reverse kinematic blend)
    let aLat = 0;
    let yawAccel = 0;
    let tireSlipLoad = 0;
    this.escActive = false;

    if (speed < 2.4 || vLong < -0.3) {
      // Low-speed & reverse kinematic Ackermann steering
      const targetYawRate = (vLong / this.wheelbase) * Math.tan(driverSteerAngle);
      this.yawRate = THREE.MathUtils.lerp(this.yawRate, targetYawRate, 1 - Math.exp(-16 * dt));
      aLat = THREE.MathUtils.clamp(-vLat * 10.0, -18.0, 18.0);
      if (speed < 0.08 && Math.abs(aDrive) < 0.25) {
        this.velocity.set(0, 0, 0);
        this.yawRate = 0;
      } else {
        const axW = fwdX * aLong + rightX * aLat;
        const azW = fwdZ * aLong + rightZ * aLat;
        this.velocity.x += axW * dt;
        this.velocity.z += azW * dt;
      }
      this.simYaw += this.yawRate * dt;
    } else {
      // Dynamic 2D bicycle tire model
      const vLongEff = Math.max(vLong, 3.0);
      const vLatFront = vLat - this.yawRate * this.lf;
      const vLatRear = vLat + this.yawRate * this.lr;

      const alphaFront = Math.atan2(vLatFront, vLongEff) + this.steerAngle;
      const alphaRear = Math.atan2(vLatRear, vLongEff);

      const brakeFrontScale = this.braking && !input.handbrake ? 1.0 - 0.20 * this.smoothBrake : 1.0;
      const brakeRearScale = this.braking && !input.handbrake ? 1.0 - 0.05 * this.smoothBrake : 1.0;

      const hbFrontScale = input.handbrake ? (isEasy ? 0.92 : isSport ? 0.84 : 0.85) : 1.0;
      const baseMuFront = isEasy ? 2.55 : isSport ? 2.14 : 2.18;
      const muFront = baseMuFront * brakeFrontScale * hbFrontScale * this.surfaceGrip;

      let muRear: number;
      if (isEasy) {
        muRear = (input.handbrake ? 2.15 : 2.75) * brakeRearScale;
      } else {
        muRear = (isSport ? 2.28 : 2.22) * brakeRearScale;
        if (input.handbrake) {
          muRear = isSport ? 1.64 : 1.48;
        }
      }
      muRear *= this.surfaceGrip;
      const snow = this.snowFactor;

      const peakAlphaF = isEasy ? 0.160 : 0.148;
      const peakAlphaR = isEasy ? 0.150 : (input.handbrake ? 0.160 : 0.132);
      // Snow: grip falls away more past the peak, so slides are longer and need a gentler hand.
      const slideRatioF = (isEasy ? 0.95 : 0.90) - snow * 0.08;
      const slideRatioR = (isEasy ? 0.95 : (input.handbrake ? 0.89 : isSport ? 0.93 : 0.88)) - snow * 0.10;

      const fyFront = -evalTireLateralForce(alphaFront, peakAlphaF, fzFront * muFront, slideRatioF);
      const fyRear = -evalTireLateralForce(alphaRear, peakAlphaR, fzRear * muRear, slideRatioR);

      const cornerDrag = Math.abs(fyFront * Math.sin(this.steerAngle)) / this.mass;
      const driftScrubRelief = input.handbrake ? 0.18 : 0.40;
      const netALong = aLong - cornerDrag * driftScrubRelief;

      aLat = (fyFront + fyRear) / this.mass;
      let yawTorque = -this.lf * fyFront + this.lr * fyRear;

      // 7. Porsche Stability Management (ESC / Drift-Angle & Yaw-Rate Controller)
      const yawRatePath = -aLat / Math.max(speed, 5.0);
      const assistedSteerAngle = THREE.MathUtils.clamp(driverSteerAngle + guidanceAngle, -0.56, 0.56);
      const kinematicYaw = (vLong / this.wheelbase) * Math.tan(assistedSteerAngle);
      const maxGripYaw = isEasy
        ? (input.handbrake ? 1.40 : (targetPeakLatAccel * 1.10) / Math.max(speed, 4.0))
        : input.handbrake
          ? isSport
            ? 1.56
            : 1.82
          : (targetPeakLatAccel * 1.12) / Math.max(speed, 4.0);
      let desiredYawRate = THREE.MathUtils.clamp(kinematicYaw, -maxGripYaw, maxGripYaw);

      if (input.handbrake) {
        const targetDriftBeta = isEasy ? 0.16 : isSport ? 0.28 : 0.36;
        const driftProgress = THREE.MathUtils.smoothstep(Math.abs(beta), targetDriftBeta * 0.4, targetDriftBeta);
        const holdYawRate = yawRatePath - Math.sign(beta) * Math.max(0, Math.abs(beta) - targetDriftBeta) * 5.2;
        desiredYawRate = THREE.MathUtils.lerp(desiredYawRate, holdYawRate, driftProgress);
        desiredYawRate = THREE.MathUtils.clamp(desiredYawRate, -maxGripYaw, maxGripYaw);
      }

      const yawErr = this.yawRate - desiredYawRate;

      // Straight-line self-settling when driver centers steering (gated by guidanceAngle in curves)
      const straightRelease =
        Math.abs(rawSteer) < (isWheel ? 0.03 : 0.04) &&
        !input.handbrake &&
        Math.abs(guidanceAngle) < 0.025;
      if (straightRelease) {
        const settleGain = isEasy
          ? (isWheel ? 3600 : 4200)
          : (isWheel ? (isSport ? 2200 : 1100) : isSport ? 3600 : 2000);
        yawTorque -= this.yawRate * settleGain;
      }

      // ESC intervenes cleanly if rear tries to spin past safe slip angle or yaw exceeds envelope
      const maxSafeBeta = isEasy
        ? (input.handbrake ? 0.16 : 0.08 + snow * 0.04)
        : (input.handbrake ? (isSport ? 0.28 : 0.36) : isSport ? 0.12 : 0.22);
      const betaExcess = Math.max(0, Math.abs(beta) - maxSafeBeta);
      if (input.handbrake || betaExcess > 0.004 || ((isSport || isEasy) && Math.abs(yawErr) > (isEasy ? 0.15 : 0.22))) {
        if (betaExcess > 0.004 || Math.abs(yawErr) > (isEasy ? 0.18 : 0.25)) this.escActive = true;
        const betaGain = isEasy
          ? 52000
          : (input.handbrake ? (isSport ? 42000 : 36000) : isSport ? 22000 : 14500);
        const yawGain = isEasy
          ? 9600
          : (input.handbrake ? (isSport ? 8800 : 7400) : isSport ? 3400 : 1800);
        const escBetaTorque = -Math.sign(beta) * betaExcess * betaGain;
        const escYawTorque = -yawErr * yawGain;
        yawTorque += escBetaTorque + escYawTorque;
      }

      if (!isEasy && input.handbrake && Math.abs(curvedSteer) > 0.1 && speed > 7.0 && Math.abs(beta) < 0.14 && Math.abs(this.yawRate) < maxGripYaw * 0.6) {
        yawTorque += curvedSteer * 380;
      }

      yawTorque -= this.yawRate * (input.handbrake ? 650 : 500);
      yawAccel = yawTorque / this.iz;

      const axWorld = fwdX * netALong + rightX * aLat;
      const azWorld = fwdZ * netALong + rightZ * aLat;
      this.velocity.x += axWorld * dt;
      this.velocity.z += azWorld * dt;
      this.yawRate += yawAccel * dt;

      if (speed < 4.5 && vLong > 0) {
        const blend = THREE.MathUtils.clamp((speed - 2.4) / 2.1, 0, 1);
        const kinYaw = (vLong / this.wheelbase) * Math.tan(assistedSteerAngle);
        this.yawRate = THREE.MathUtils.lerp(kinYaw, this.yawRate, blend);
      }

      this.simYaw += this.yawRate * dt;

      const slipRatio = Math.max(Math.abs(alphaFront) / peakAlphaF, Math.abs(alphaRear) / peakAlphaR);
      tireSlipLoad = THREE.MathUtils.clamp(
        (slipRatio - 0.62) * 0.9 + (input.handbrake && speed > 6 ? 0.55 : 0),
        0,
        1
      );
    }

    // Clamp top speed cleanly (easy: 40.5 m/s ~ 146 km/h by default, sport/track: 65.5 m/s)
    const maxSpeed = isEasy ? this.easyTopSpeedMs : 65.5;
    const newSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    if (newSpeed > maxSpeed) {
      const cap = maxSpeed / newSpeed;
      this.velocity.x *= cap;
      this.velocity.z *= cap;
    }

    // Advance world position
    this.simPosition.x += this.velocity.x * dt;
    this.simPosition.z += this.velocity.z * dt;

    this.resolveTrackAndBarriers(dt, isEasy);


    this.updateAttitudeAndDrivetrain(dt, aLong, aLat, fwdX, fwdZ, tireSlipLoad);
  }

  /**
   * Drift Academy handling (driftAssist set): lower, progressive grip with power oversteer, a handbrake that
   * unloads the rear, and an assist that points the front wheels along the slide (automatic counter-steer)
   * so drifts can be held with a keyboard or a wheel without force feedback. A slip-angle limiter catches
   * spins; it is generous at Pro (assist 0) and firm at Kids (assist 1).
   */
  private integrateDrift(dt: number, input: CarInput): void {
    const assist = THREE.MathUtils.clamp(this.driftAssist ?? 0, 0, 1);
    const lerp = THREE.MathUtils.lerp;
    const forgivingWalls = assist >= 0.5;

    if (this.wallHitCooldown > 0) this.wallHitCooldown = Math.max(0, this.wallHitCooldown - dt);
    if (this.shiftBlipTimer > 0) this.shiftBlipTimer = Math.max(0, this.shiftBlipTimer - dt);
    this.wallImpact = Math.max(0, this.wallImpact - dt * 3.2);
    this.wallContact = false;
    this.escActive = false;

    const fwdX = -Math.sin(this.simYaw);
    const fwdZ = -Math.cos(this.simYaw);
    const rightX = Math.cos(this.simYaw);
    const rightZ = -Math.sin(this.simYaw);
    const vLong = this.velocity.x * fwdX + this.velocity.z * fwdZ;
    const vLat = this.velocity.x * rightX + this.velocity.z * rightZ;
    const speed = Math.hypot(vLong, vLat);

    // Full-range body slip angle (drifts run well past the racing modes' small-angle estimate).
    const beta = speed > 2.5 ? Math.atan2(vLat, Math.max(Math.abs(vLong), 0.5)) : 0;
    this.slipAngleDeg = THREE.MathUtils.radToDeg(beta);
    if (this.prevBeta === null) this.prevBeta = beta;

    const { isWheel, curvedSteer } = this.updateDriverInputs(dt, input, speed, assist >= 0.5);

    // Steering: generous lock (more of it when counter-steering a slide, like a drift car's extended lock),
    // plus an automatic counter-steer toward the front axle's direction of travel.
    // In a slide the nose points into the turn: beta < 0 is a right-hand drift, so steering left (+) counters it.
    const counterSteering = curvedSteer * beta < 0;
    const baseLock = lerp(0.62, 0.4, THREE.MathUtils.smoothstep(speed, 6, 32));
    const lock = counterSteering ? Math.max(baseLock, Math.min(0.85, Math.abs(beta) + 0.22)) : baseLock;
    const vLongEff = Math.max(vLong, 3.0);
    const alignAngle = THREE.MathUtils.clamp(-Math.atan2(vLat - this.yawRate * this.lf, vLongEff), -0.75, 0.75);
    const counterBlend =
      lerp(isWheel ? 0.12 : 0.35, isWheel ? 0.8 : 0.92, assist) * THREE.MathUtils.smoothstep(Math.abs(beta), 0.03, 0.14);
    const targetWheelAngle = THREE.MathUtils.clamp(curvedSteer * lock + alignAngle * counterBlend, -0.8, 0.8);
    this.steerAngle = lerp(this.steerAngle, targetWheelAngle, 1 - Math.exp(-(isWheel ? 30 : 26) * dt));

    // Longitudinal: power, brakes (with the usual stop-then-reverse hold), handbrake drag, drag.
    const topSpeed = lerp(38, 25, assist);
    let aDrive = 0;
    this.braking = false;
    let powerShare = 0;
    if (this.smoothThrottle > 0.01) {
      const speedNorm = Math.min(1, Math.max(0, vLong) / topSpeed);
      const powerCurve = 1.0 - 0.6 * speedNorm;
      aDrive += this.smoothThrottle * lerp(13.0, 9.6, assist) * powerCurve * (1 - lerp(0.3, 0.6, assist) * this.rearWheelspin);
      powerShare = this.smoothThrottle * powerCurve;
    }
    if (this.smoothBrake > 0.01) {
      if (vLong > 0.8) {
        aDrive -= this.smoothBrake * 22.0;
        this.braking = true;
        this.stopHoldTimer = 0;
      } else if (vLong > -0.25 && this.stopHoldTimer < 0.3) {
        aDrive -= Math.sign(vLong) * Math.min(Math.abs(vLong) / dt, 18.0);
        this.braking = true;
        this.stopHoldTimer += dt;
      } else {
        aDrive -= this.smoothBrake * 8.2;
        this.braking = true;
      }
    } else {
      this.stopHoldTimer = 0;
    }
    if (input.handbrake) {
      if (Math.abs(vLong) > 0.4) aDrive -= Math.sign(vLong) * (speed > 8 ? 3.2 : 1.5);
      this.braking = true;
    }
    const liftEngineBrake = this.smoothThrottle < 0.05 && this.smoothBrake < 0.05 && vLong > 1.0 ? 1.2 : 0;
    const aLong =
      aDrive - 0.00112 * vLong * Math.abs(vLong) - (Math.abs(vLong) > 0.05 ? 0.32 * Math.sign(vLong) : 0) - liftEngineBrake;

    // Axle loads with longitudinal weight transfer (lift-off and braking load the nose).
    const staticWeight = this.mass * GRAVITY;
    const weightTransfer = THREE.MathUtils.clamp(
      (this.prevLongAccel * this.mass * this.cgHeight) / this.wheelbase,
      -0.15 * staticWeight,
      0.15 * staticWeight
    );
    const fzFront = staticWeight * (this.lr / this.wheelbase) - weightTransfer;
    const fzRear = staticWeight * (this.lf / this.wheelbase) + weightTransfer;

    let aLat = 0;
    let tireSlipLoad = 0;
    if (speed < 2.4 || vLong < -0.3) {
      const targetYawRate = (vLong / this.wheelbase) * Math.tan(curvedSteer * lock);
      this.yawRate = lerp(this.yawRate, targetYawRate, 1 - Math.exp(-16 * dt));
      aLat = THREE.MathUtils.clamp(-vLat * 10.0, -18.0, 18.0);
      if (speed < 0.08 && Math.abs(aDrive) < 0.25) {
        this.velocity.set(0, 0, 0);
        this.yawRate = 0;
      } else {
        this.velocity.x += (fwdX * aLong + rightX * aLat) * dt;
        this.velocity.z += (fwdZ * aLong + rightZ * aLat) * dt;
      }
      this.simYaw += this.yawRate * dt;
    } else {
      const alphaFront = Math.atan2(vLat - this.yawRate * this.lf, vLongEff) + this.steerAngle;
      const alphaRear = Math.atan2(vLat + this.yawRate * this.lr, vLongEff);

      // Rear wheelspin: once the rear is sliding, throttle keeps the tyres spinning and their side grip low,
      // so the throttle holds (or grows) the drift angle. Lifting lets the rear hook back up.
      const sliding = THREE.MathUtils.smoothstep(Math.abs(alphaRear), 0.05, 0.22);
      const launchSpin = THREE.MathUtils.smoothstep(powerShare, 0.75, 1.0) * 0.35;
      const spinTarget = this.smoothThrottle * Math.max(sliding, launchSpin);
      this.rearWheelspin = lerp(this.rearWheelspin, spinTarget, 1 - Math.exp(-(spinTarget > this.rearWheelspin ? 14 : 10) * dt));
      const tractionUse = 0.45 * powerShare;
      let rearLatScale = (1 - this.rearWheelspin * lerp(0.62, 0.5, assist)) * Math.sqrt(1 - tractionUse * tractionUse);
      let frontLatScale = 1;
      if (input.handbrake) {
        rearLatScale *= 0.42;
        frontLatScale = 0.96;
      }
      if (this.braking && !input.handbrake) frontLatScale *= 1 - 0.15 * this.smoothBrake;

      // Drift setup balance: the rear axle carries 54% of the weight but slightly less grip capacity.
      const muFront = lerp(1.34, 1.4, assist) * frontLatScale;
      const muRear = lerp(1.1, 1.16, assist) * rearLatScale;
      const fyFront = -evalTireLateralForce(alphaFront, 0.15, fzFront * muFront, 0.88);
      const fyRear = -evalTireLateralForce(alphaRear, 0.13, fzRear * muRear, 0.85);

      const cornerDrag = (Math.abs(fyFront * Math.sin(this.steerAngle)) / this.mass) * 0.35;
      aLat = (fyFront + fyRear) / this.mass;
      let yawTorque = -this.lf * fyFront + this.lr * fyRear;

      // Drift angle hold: once sliding, the throttle sets the angle the car settles at (more gas = more angle),
      // steering into the slide adds angle, steering out of it or braking lets it straighten up for a
      // transition. Pro keeps a light touch of it; Kids lean on it heavily.
      const betaRate = (beta - this.prevBeta) / dt;
      const absBeta = Math.abs(beta);
      const engage = THREE.MathUtils.smoothstep(absBeta, lerp(0.12, 0.06, assist), lerp(0.22, 0.14, assist));
      let steerInto = 0;
      let holdBeta = 0;
      let holdStrength = 0;
      if (engage > 0 && speed > 6) {
        steerInto = curvedSteer * Math.sign(beta);
        holdBeta = THREE.MathUtils.clamp(
          0.2 + 0.32 * this.smoothThrottle + 0.14 * steerInto - 0.2 * this.smoothBrake,
          0.05,
          lerp(0.95, 0.62, assist)
        );
        holdStrength = engage * (steerInto < -0.5 ? 0.35 : 1);
        yawTorque +=
          lerp(0.8, 1.0, assist) * holdStrength *
          (Math.sign(beta) * (holdBeta - absBeta) * lerp(9000, 14000, assist) - betaRate * 4500);
      }
      // Spin limiter: past the assist's maximum angle a firm restoring torque swings the nose back.
      const betaExcess = absBeta - lerp(1.05, 0.75, assist);
      if (betaExcess > 0) {
        yawTorque -= Math.sign(beta) * betaExcess * lerp(16000, 32000, assist);
        this.escActive = true;
      }
      yawTorque -= this.yawRate * 1200;

      // Side forces of a sliding car partly oppose its travel. Drift tyres on sealed concrete skate more than
      // they scrub, so only part of that drag is kept and a held drift keeps its speed on the throttle.
      let axW = fwdX * (aLong - cornerDrag) + rightX * aLat;
      let azW = fwdZ * (aLong - cornerDrag) + rightZ * aLat;
      const tangX = this.velocity.x / speed;
      const tangZ = this.velocity.z / speed;
      const latAlongTravel = aLat * (rightX * tangX + rightZ * tangZ);
      if (latAlongTravel < 0) {
        const relief = -latAlongTravel * lerp(0.6, 0.3, assist) * THREE.MathUtils.smoothstep(absBeta, 0.08, 0.3);
        axW += tangX * relief;
        azW += tangZ * relief;
      }
      // Kids / Sport line assist: steering into a held drift tightens its arc, so a slide can follow the
      // corner instead of washing out into the outside wall.
      if (holdStrength > 0 && steerInto > 0) {
        const lineAccel = assist * assist * 3.2 * steerInto * holdStrength;
        const turnSign = -Math.sign(beta); // beta < 0 is a right-hand drift: push toward the right
        axW += -tangZ * turnSign * lineAccel;
        azW += tangX * turnSign * lineAccel;
      }
      this.velocity.x += axW * dt;
      this.velocity.z += azW * dt;
      this.yawRate += (yawTorque / this.iz) * dt;
      // Kids / Sport angle servo: steer the yaw rate so the slip angle settles on the held angle.
      if (holdStrength > 0) {
        const velYawRate = this.yawRate - betaRate;
        const desiredYawRate = velYawRate + Math.sign(beta) * (holdBeta - absBeta) * 4.0;
        const servo = 7 * assist * assist * holdStrength;
        this.yawRate += (desiredYawRate - this.yawRate) * (1 - Math.exp(-servo * dt));
      }
      if (speed < 4.5 && vLong > 0) {
        const blend = THREE.MathUtils.clamp((speed - 2.4) / 2.1, 0, 1);
        this.yawRate = lerp((vLong / this.wheelbase) * Math.tan(this.steerAngle), this.yawRate, blend);
      }
      this.simYaw += this.yawRate * dt;

      const slideAmount = THREE.MathUtils.smoothstep(Math.abs(alphaRear), 0.1, 0.45);
      tireSlipLoad = THREE.MathUtils.clamp(slideAmount + (input.handbrake && speed > 6 ? 0.35 : 0), 0, 1);
    }

    const newSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    if (newSpeed > topSpeed) {
      this.velocity.x *= topSpeed / newSpeed;
      this.velocity.z *= topSpeed / newSpeed;
    }
    this.simPosition.x += this.velocity.x * dt;
    this.simPosition.z += this.velocity.z * dt;

    this.prevBeta = beta;
    this.resolveTrackAndBarriers(dt, forgivingWalls);
    this.updateAttitudeAndDrivetrain(dt, aLong, aLat, fwdX, fwdZ, tireSlipLoad);
  }

  /**
   * Smooth the pedals and shape the driver's steering (Thrustmaster 458 wheel, analog stick or keyboard).
   * Updates smoothThrottle / smoothBrake / steerInput and returns the response-curved steering command.
   */
  private updateDriverInputs(
    dt: number,
    input: CarInput,
    speed: number,
    isEasy: boolean
  ): { isWheel: boolean; isAnalog: boolean; rawSteer: number; curvedSteer: number } {
    const isWheel = input.inputSource === 'wheel';
    const isAnalog = isWheel || Boolean(input.isAnalog);
    const rawThrottle = THREE.MathUtils.clamp(input.throttle, 0, 1);
    const rawBrake = THREE.MathUtils.clamp(input.brake, 0, 1);
    const rawSteer = THREE.MathUtils.clamp(input.steer, -1, 1);

    // Higher pedal bandwidth for physical analog pedals (crisp trail-braking & launch modulation)
    const throttleRate = isWheel ? 38 : 20;
    const brakeRate = isWheel ? 42 : 24;
    this.smoothThrottle = THREE.MathUtils.lerp(this.smoothThrottle, rawThrottle, 1 - Math.exp(-throttleRate * dt));
    this.smoothBrake = THREE.MathUtils.lerp(this.smoothBrake, rawBrake, 1 - Math.exp(-brakeRate * dt));

    if (isWheel) {
      // Thrustmaster Ferrari 458 Italia (270 deg +/-135 deg):
      // In 'easy' mode: calm progressive curve sign(x) * (0.38 * |x| + 0.62 * |x|^1.95), filter rate 20
      // In 'sport'/'track' mode: refined progressive curve sign(x) * (0.58 * |x| + 0.42 * |x|^1.75), filter rate 30
      const absSteer = Math.abs(rawSteer);
      let shaped: number;
      let filterRate: number;
      if (isEasy) {
        shaped = Math.sign(rawSteer) * (0.38 * absSteer + 0.62 * Math.pow(absSteer, 1.95));
        filterRate = 20;
      } else {
        shaped = Math.sign(rawSteer) * (0.58 * absSteer + 0.42 * Math.pow(absSteer, 1.75));
        filterRate = 30;
      }
      this.steerInput = THREE.MathUtils.lerp(this.steerInput, shaped, 1 - Math.exp(-filterRate * dt));
    } else if (isAnalog) {
      // Direct high-bandwidth analog stick curve
      const shaped = Math.sign(rawSteer) * (0.55 * Math.abs(rawSteer) + 0.45 * Math.pow(Math.abs(rawSteer), 2.1));
      this.steerInput = THREE.MathUtils.lerp(this.steerInput, shaped, 1 - Math.exp(-24 * dt));
    } else {
      // Progressive keyboard ramp-in, razor-fast recenter & chicane reversal
      const highSpeedFrac = THREE.MathUtils.smoothstep(speed, 16, 56);
      const rampInRate = isEasy
        ? THREE.MathUtils.lerp(4.4, 2.2, highSpeedFrac)
        : THREE.MathUtils.lerp(5.4, 2.75, highSpeedFrac);
      const centerReturnRate = isEasy ? 14.0 : 12.0;
      const reverseRate = isEasy ? 15.0 : 14.0;

      if (Math.abs(rawSteer) < 0.02) {
        const stepBack = centerReturnRate * dt;
        if (Math.abs(this.steerInput) <= stepBack) this.steerInput = 0;
        else this.steerInput -= Math.sign(this.steerInput) * stepBack;
      } else {
        const reversing = this.steerInput * rawSteer < -0.01;
        const rate = reversing ? reverseRate : rampInRate;
        const delta = rawSteer - this.steerInput;
        const maxStep = rate * dt;
        if (Math.abs(delta) <= maxStep) this.steerInput = rawSteer;
        else this.steerInput += Math.sign(delta) * maxStep;
      }
    }

    // Non-linear digital response curve so short taps (0.10-0.25s) give surgical precision while holds reach 100%
    const curvedSteer = isAnalog
      ? this.steerInput
      : Math.sign(this.steerInput) *
        (0.30 * Math.abs(this.steerInput) + 0.70 * Math.pow(Math.abs(this.steerInput), 1.75));
    return { isWheel, isAnalog, rawSteer, curvedSteer };
  }

  /** Project onto the track spline and glide along the barriers (forgiving street-circuit walls). */
  private resolveTrackAndBarriers(dt: number, isEasy: boolean): void {
    // 8. Track spline projection & forgiving AAA street-barrier wall-glide
    let sample = this.track.projectPoint(this.simPosition, this.trackHintIdx);
    this.trackHintIdx = sample.index;
    this.simPosition.y = sample.elevation;

    // 8a. Centre-line limit: the barrier glide keeps the car's centre inside the usable width.
    const maxLat = this.maxLateralOffset;
    if (Math.abs(sample.lateralOffset) > maxLat) {
      const sign = Math.sign(sample.lateralOffset); // +1 right barrier, -1 left barrier
      const excess = Math.abs(sample.lateralOffset) - maxLat;
      this.simPosition.x -= sample.right.x * sign * excess;
      this.simPosition.z -= sample.right.z * sign * excess;
      this.applyBarrierContact(sample, sign, dt, isEasy);
      // Re-project so lastSample has exact post-push lateralOffset (never stale > maxLat)
      sample = this.track.projectPoint(this.simPosition, this.trackHintIdx);
      sample.lateralOffset = THREE.MathUtils.clamp(sample.lateralOffset, -maxLat, maxLat);
      this.simPosition.y = sample.elevation;
    }

    // 8b. Body footprint: a yawed car (sideways drift) has its rear corners further out than its centre,
    // so the corners must stay inside the barrier line too. Push the whole car in by the worst corner's excess.
    const footprint = this.worstFootprintBarrierExcess();
    if (footprint !== null) {
      const { corner, excess, sign } = footprint;
      this.simPosition.x -= corner.right.x * sign * excess;
      this.simPosition.z -= corner.right.z * sign * excess;
      this.applyBarrierContact(corner, sign, dt, isEasy);
      sample = this.track.projectPoint(this.simPosition, this.trackHintIdx);
      this.simPosition.y = sample.elevation;
    }

    this.lastSample = sample;
  }

  /**
   * Worst barrier intrusion among the four body corners (null when all corners are inside).
   * Uses the rotated 911 footprint (half length / half width) around the car centre.
   */
  private worstFootprintBarrierExcess(): { corner: TrackSample; excess: number; sign: number } | null {
    const fwdX = -Math.sin(this.simYaw);
    const fwdZ = -Math.cos(this.simYaw);
    const rightX = Math.cos(this.simYaw);
    const rightZ = -Math.sin(this.simYaw);
    const limit = this.track.halfWidth - FOOTPRINT_BARRIER_MARGIN;
    const probe = new THREE.Vector3();
    let worst: { corner: TrackSample; excess: number; sign: number } | null = null;
    for (const along of [-FOOTPRINT_HALF_LENGTH, FOOTPRINT_HALF_LENGTH]) {
      for (const across of [-FOOTPRINT_HALF_WIDTH, FOOTPRINT_HALF_WIDTH]) {
        probe.set(
          this.simPosition.x + fwdX * along + rightX * across,
          this.simPosition.y,
          this.simPosition.z + fwdZ * along + rightZ * across
        );
        const corner = this.track.projectPoint(probe, this.trackHintIdx);
        const excess = Math.abs(corner.lateralOffset) - limit;
        if (excess > 0 && (worst === null || excess > worst.excess)) {
          worst = { corner, excess, sign: Math.sign(corner.lateralOffset) };
        }
      }
    }
    return worst;
  }

  /** Shared barrier response: kill the outward velocity, scrub the rest, damp scrape and align the nose. */
  private applyBarrierContact(sample: TrackSample, sign: number, dt: number, isEasy: boolean): void {
    // Decompose velocity along barrier normal & tangent
    const vDotRight = this.velocity.x * sample.right.x + this.velocity.z * sample.right.z;
    const vDotTang = this.velocity.x * sample.tangent.x + this.velocity.z * sample.tangent.z;
    const vNormalOut = vDotRight * sign; // > 0 moving INTO wall

    if (vNormalOut > 0) {
      const speedBefore = Math.hypot(vDotTang, vNormalOut);
      const impactSin = vNormalOut / Math.max(speedBefore, 1.0);

      // Angle-scaled one-shot impact scrub (shallow brush barely slows; oblique hit scrubs smoothly)
      // Easy mode: max impact scrub 0.10; Sport/Track: 0.30
      const maxImpactScrub = isEasy ? 0.10 : 0.30;
      const impactScrub = vNormalOut > 1.5 ? Math.min(maxImpactScrub, 0.25 * Math.pow(impactSin, 1.35)) : 0;
      const keptTang = vDotTang * (1.0 - impactScrub);
      const sepInward = Math.min(0.28, vNormalOut * 0.03);

      this.velocity.x = sample.tangent.x * keptTang - sample.right.x * sign * sepInward;
      this.velocity.z = sample.tangent.z * keptTang - sample.right.z * sign * sepInward;

      if (vNormalOut > 1.1 && this.wallHitCooldown <= 0) {
        this.wallHits += 1;
        this.wallHitCooldown = 0.45;
      }
      this.wallImpact = Math.max(this.wallImpact, THREE.MathUtils.clamp(vNormalOut / 15.0, 0, 1));
    }

    // Continuous barrier scrape friction (easy: 1.2 * dt; sport/track: 2.8 * dt)
    const curTang = this.velocity.x * sample.tangent.x + this.velocity.z * sample.tangent.z;
    const scrapeRate = isEasy ? 1.2 : 2.8;
    const scrapeDecel = scrapeRate * dt;
    if (Math.abs(curTang) > scrapeDecel) {
      const sc = (Math.abs(curTang) - scrapeDecel) / Math.abs(curTang);
      this.velocity.x *= sc;
      this.velocity.z *= sc;
    }

    // Smooth dt-scaled yaw alignment ONLY when nose points into the barrier
    const postFwdX = -Math.sin(this.simYaw);
    const postFwdZ = -Math.cos(this.simYaw);
    const noseIntoWall = (postFwdX * sample.right.x + postFwdZ * sample.right.z) * sign;
    if (noseIntoWall > 0.015) {
      const wallYaw = Math.atan2(-sample.tangent.x, -sample.tangent.z);
      const yawDiff = shortAngleDiff(this.simYaw, wallYaw);
      const alignRate = isEasy ? 10.0 : 6.5;
      this.simYaw += yawDiff * (1 - Math.exp(-alignRate * dt));
      this.yawRate *= Math.exp(-9.0 * dt);
    }

    this.wallContact = true;
  }

  /** Suspension attitude, G telemetry, wheel spin and the PDK gearbox after a fixed step. */
  private updateAttitudeAndDrivetrain(
    dt: number,
    aLong: number,
    aLat: number,
    fwdX: number,
    fwdZ: number,
    tireSlipLoad: number
  ): void {
    // 9. Suspension pitch/roll, G-meter telemetry, wheel spin, 6-speed PDK gearbox
    const postLong = this.velocity.x * fwdX + this.velocity.z * fwdZ;
    this.prevLongAccel = THREE.MathUtils.lerp(this.prevLongAccel, aLong, 1 - Math.exp(-16 * dt));
    this.longG = this.prevLongAccel / GRAVITY;
    this.lateralG = THREE.MathUtils.lerp(this.lateralG, aLat / GRAVITY, 1 - Math.exp(-16 * dt));

    this.wheelSpin -= (postLong * dt) / this.wheelRadius;

    // Authentic 911 GT3 suspension attitude:
    // +rotation.x lifts nose (-Z -> +Y = squat under accel); -rotation.x dives nose under braking
    const targetPitch = THREE.MathUtils.clamp(this.prevLongAccel * 0.0016, -0.032, 0.024);
    // Turning left (aLat < 0, leftward centripetal force) rolls body outward right (-rotation.z)
    const targetRoll = THREE.MathUtils.clamp(aLat * 0.0019, -0.042, 0.042);
    this.pitch = THREE.MathUtils.lerp(this.pitch, targetPitch, 1 - Math.exp(-11 * dt));
    this.roll = THREE.MathUtils.lerp(this.roll, targetRoll, 1 - Math.exp(-11 * dt));

    this.tireSlip = THREE.MathUtils.lerp(this.tireSlip, tireSlipLoad, 1 - Math.exp(-14 * dt));
    this.updateGearAndRpm(Math.abs(postLong), postLong < -0.6, this.smoothThrottle, dt);
  }

  private updateGearAndRpm(absFwd: number, inReverse: boolean, throttle: number, dt: number): void {
    if (inReverse) {
      this.gear = 0;
      this.rpm = THREE.MathUtils.lerp(this.rpm, 1600 + (absFwd / 15) * 5200, 1 - Math.exp(-14 * dt));
      return;
    }

    let g = 1;
    for (let i = 0; i < this.gearTopSpeeds.length; i++) {
      if (absFwd <= this.gearTopSpeeds[i] * 0.94 || i === this.gearTopSpeeds.length - 1) {
        g = i + 1;
        break;
      }
    }
    if (g < this.prevGear && absFwd > 8) {
      this.shiftBlipTimer = 0.14; // PDK auto-blip on downshift
    }
    this.prevGear = g;
    this.gear = g;

    const prevTop = g === 1 ? 0 : this.gearTopSpeeds[g - 2] * 0.56;
    const currTop = this.gearTopSpeeds[g - 1];
    const frac = THREE.MathUtils.clamp((absFwd - prevTop) / Math.max(1, currTop - prevTop), 0, 1);
    const blip = this.shiftBlipTimer > 0 ? 650 : 0;
    const targetRpm = Math.min(9000, Math.max(1200 + throttle * 1100, 2400 + frac * 6500) + blip);
    this.rpm = THREE.MathUtils.lerp(this.rpm, targetRpm, 1 - Math.exp(-15 * dt));
  }
}
