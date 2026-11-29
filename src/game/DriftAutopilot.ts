import { CarInput, PorschePhysics } from './PorschePhysics';
import { TrackSpline } from './TrackSpline';

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

/** Yaw angle (repo convention: forward = (-sin yaw, -cos yaw)) of a world direction. */
function yawOf(x: number, z: number): number {
  return Math.atan2(-x, -z);
}

export interface DriftAutopilotStyle {
  /** Use the handbrake to start drifts at corner entry. */
  handbrake: boolean;
  /** Throttle held while drifting. */
  driftThrottle: number;
  /** Extra corner speed over the grip estimate (1 = cautious). */
  aggression: number;
}

export const KID_STYLE: DriftAutopilotStyle = { handbrake: true, driftThrottle: 1, aggression: 1.25 };

/**
 * A simple scripted driver for the drift course: follows the centreline with pure pursuit, brakes for
 * corners and kicks the car into a drift with a handbrake tap, then steers the slide's velocity along
 * the course. Crude on purpose: it plays like a kid who knows "handbrake, steer, full gas".
 */
export class DriftAutopilot {
  private hbTimer = 0;
  private hbCooldown = 0;

  constructor(
    private readonly track: TrackSpline,
    private readonly car: PorschePhysics,
    private readonly style: DriftAutopilotStyle = KID_STYLE
  ) {}

  input(dt: number): CarInput {
    const car = this.car;
    const sample = car.trackSample;
    const speed = Math.hypot(car.velocity.x, car.velocity.z);
    const n = this.track.count;

    // Pure-pursuit target on the centreline.
    const ahead = 10 + speed * 0.55;
    let idx = sample.index;
    let d = 0;
    while (d < ahead) {
      const next = (idx + 1) % n;
      d += this.track.points[idx].distanceTo(this.track.points[next]);
      idx = next;
    }
    const target = this.track.points[idx];
    const desiredYaw = yawOf(target.x - car.position.x, target.z - car.position.z);

    // Upcoming curvature (next ~30 m) for speed choice and drift entry.
    let peakCurv = 0;
    for (let k = 0; k < 16; k++) {
      const c = this.track.curvatures[(sample.index + k) % n];
      if (Math.abs(c) > Math.abs(peakCurv)) peakCurv = c;
    }
    const radius = Math.abs(peakCurv) > 1e-3 ? 1 / Math.abs(peakCurv) : 999;
    const targetSpeed = Math.min(26, Math.sqrt(1.1 * 9.81 * radius) * this.style.aggression);

    const drifting = Math.abs(car.slipAngleDeg) > 10 && speed > 5;
    const velYaw = speed > 1 ? yawOf(car.velocity.x, car.velocity.z) : car.yaw;
    const err = wrap(desiredYaw - (drifting ? velYaw : car.yaw));
    let steer = Math.max(-1, Math.min(1, err * (drifting ? 3.2 : 2.4)));

    this.hbCooldown = Math.max(0, this.hbCooldown - dt);
    this.hbTimer = Math.max(0, this.hbTimer - dt);
    const cornerNear = Math.abs(peakCurv) > 0.025;
    if (this.style.handbrake && cornerNear && !drifting && speed > 9 && this.hbCooldown <= 0) {
      this.hbTimer = 0.25;
      this.hbCooldown = 2.0;
    }
    const handbrake = this.hbTimer > 0;
    if (handbrake) steer = Math.sign(peakCurv) || steer;

    const tooFast = speed > targetSpeed + 3 && !drifting;
    return {
      throttle: tooFast ? 0 : drifting ? this.style.driftThrottle : 1,
      brake: tooFast ? 0.6 : 0,
      steer,
      handbrake,
      isAnalog: false,
      inputSource: 'keyboard',
    };
  }
}
