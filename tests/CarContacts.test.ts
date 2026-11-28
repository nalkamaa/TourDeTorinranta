import { describe, expect, it } from 'vitest';
import { ContactBody, resolveCarContacts } from '../src/game/CarContacts';
import { HandlingMode, PorschePhysics } from '../src/game/PorschePhysics';
import { bigCircleTrack } from './helpers/syntheticTrack';

/** Minimal rigid body: yaw 0 faces -Z (same convention as PorschePhysics). */
class Body implements ContactBody {
  simPos = { x: 0, z: 0 };
  velocity = { x: 0, z: 0 };
  yawRate = 0;
  impact = 0;
  constructor(x: number, z: number, public simHeading = 0, public handlingMode: HandlingMode = 'sport') {
    this.simPos = { x, z };
  }
  applyContact(px: number, pz: number, dvx: number, dvz: number, dyaw: number, impact: number): void {
    this.simPos.x += px;
    this.simPos.z += pz;
    this.velocity.x += dvx;
    this.velocity.z += dvz;
    this.yawRate += dyaw;
    this.impact = Math.max(this.impact, impact);
  }
}

describe('CarContacts', () => {
  it('ignores cars that are apart', () => {
    const a = new Body(0, 0);
    const b = new Body(3.0, 0); // side by side with 1.15 m daylight
    const c = new Body(0, 6.0); // 6 m behind (car is 4.57 m)
    expect(resolveCarContacts([a, b, c])).toHaveLength(0);
  });

  it('rear-end bump: separates the cars and conserves momentum', () => {
    const front = new Body(0, 0);
    const rear = new Body(0, 4.0); // overlapping nose-to-tail
    front.velocity.z = -20; // driving forward (-Z) at 20 m/s
    rear.velocity.z = -26; // catching up at 26 m/s
    const events = resolveCarContacts([front, rear]);
    expect(events).toHaveLength(1);
    expect(events[0].closingSpeed).toBeCloseTo(6, 1);
    // Rear car slowed, front car pushed forward; total momentum unchanged.
    expect(rear.velocity.z).toBeGreaterThan(-26);
    expect(front.velocity.z).toBeLessThan(-20);
    expect(front.velocity.z + rear.velocity.z).toBeCloseTo(-46, 6);
    // Now separated
    expect(resolveCarContacts([front, rear])).toHaveLength(0);
  });

  it('side swipe in GT3 modes adds a yaw kick; Easy (Kids) keeps cars straight', () => {
    const run = (mode: HandlingMode) => {
      const a = new Body(0, 0, 0, mode);
      const b = new Body(1.7, -2.7, 0, mode); // b's tail overlapping a's front-right corner
      b.velocity.x = -6; // moving into a from the right
      resolveCarContacts([a, b]);
      return a;
    };
    const sport = run('sport');
    const easy = run('easy');
    expect(Math.abs(sport.yawRate)).toBeGreaterThan(0.05);
    // A shove on the front-right pushes the nose left: +yaw.
    expect(sport.yawRate).toBeGreaterThan(0);
    expect(easy.yawRate).toBe(0);
    // Easy bumps are softer (less restitution).
    expect(Math.abs(easy.velocity.x)).toBeLessThan(Math.abs(sport.velocity.x));
  });

  it('works directly on PorschePhysics cars and stays jitter-free (render pose moves too)', () => {
    const track = bigCircleTrack();
    const a = new PorschePhysics(track);
    const b = new PorschePhysics(track);
    a.setPose(0, -0.8, 0, 20);
    b.setPose(0, 0.8, 0, 20);
    const before = a.position.clone();
    const events = resolveCarContacts([a, b]);
    expect(events).toHaveLength(1);
    const sep = Math.hypot(a.simPos.x - b.simPos.x, a.simPos.z - b.simPos.z);
    expect(sep).toBeGreaterThan(1.85);
    expect(a.position.distanceTo(before)).toBeGreaterThan(0.1);
    expect(a.position.x).toBeCloseTo(a.simPos.x, 6);
  });
});
