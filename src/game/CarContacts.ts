import { HandlingMode } from './PorschePhysics';

/** Minimal view of a simulated car needed for car-to-car contact (PorschePhysics satisfies it). */
export interface ContactBody {
  readonly simPos: { readonly x: number; readonly z: number };
  readonly simHeading: number;
  readonly velocity: { readonly x: number; readonly z: number };
  readonly handlingMode: HandlingMode;
  applyContact(pushX: number, pushZ: number, dvX: number, dvZ: number, dYawRate: number, impact: number): void;
}

export interface ContactEvent {
  a: number;
  b: number;
  closingSpeed: number; // m/s along the contact normal
}

/**
 * 911 footprint (4.57 m x 1.85 m) approximated by three overlapping discs along the body axis.
 * Cheap, rotation-aware, and smooth enough that side-by-side rubbing slides instead of snagging.
 */
const DISC_OFFSETS = [-1.42, 0, 1.42];
const DISC_RADIUS = 0.93;
const MASS_OVER_INERTIA = 1435 / 2180;

/**
 * Resolve overlaps between every pair of cars: separate them, exchange momentum along the contact
 * normal (soft, mostly inelastic bump), scrub a little sideways speed and add a yaw kick for
 * off-centre hits. Easy (Kids) mode uses gentler bumps with no spin-inducing yaw kick.
 */
export function resolveCarContacts(bodies: ContactBody[]): ContactEvent[] {
  const events: ContactEvent[] = [];
  for (let i = 0; i < bodies.length; i++) {
    for (let j = i + 1; j < bodies.length; j++) {
      const ev = resolvePair(bodies[i], bodies[j]);
      if (ev !== null) events.push({ a: i, b: j, closingSpeed: ev });
    }
  }
  return events;
}

function resolvePair(A: ContactBody, B: ContactBody): number | null {
  const ax = A.simPos.x;
  const az = A.simPos.z;
  const bx = B.simPos.x;
  const bz = B.simPos.z;
  // Broad phase: bounding circles (half length + radius).
  const reach = 2 * (DISC_OFFSETS[DISC_OFFSETS.length - 1] + DISC_RADIUS);
  const cdx = ax - bx;
  const cdz = az - bz;
  if (cdx * cdx + cdz * cdz > reach * reach) return null;

  const afx = -Math.sin(A.simHeading);
  const afz = -Math.cos(A.simHeading);
  const bfx = -Math.sin(B.simHeading);
  const bfz = -Math.cos(B.simHeading);

  // Narrow phase: deepest disc-disc overlap.
  let bestPen = 0;
  let nx = 0;
  let nz = 0;
  let px = 0;
  let pz = 0;
  for (const oa of DISC_OFFSETS) {
    const pax = ax + afx * oa;
    const paz = az + afz * oa;
    for (const ob of DISC_OFFSETS) {
      const pbx = bx + bfx * ob;
      const pbz = bz + bfz * ob;
      const dx = pax - pbx;
      const dz = paz - pbz;
      const d = Math.hypot(dx, dz);
      const pen = 2 * DISC_RADIUS - d;
      if (pen > bestPen) {
        bestPen = pen;
        if (d > 1e-4) {
          nx = dx / d;
          nz = dz / d;
        } else {
          // Perfectly coincident discs: separate sideways relative to A.
          nx = Math.cos(A.simHeading);
          nz = -Math.sin(A.simHeading);
        }
        px = (pax + pbx) * 0.5;
        pz = (paz + pbz) * 0.5;
      }
    }
  }
  if (bestPen <= 0) return null;

  const gentle = A.handlingMode === 'easy' || B.handlingMode === 'easy';

  // Equal masses: each car moves half the overlap (+ a hair so contact doesn't re-trigger).
  const push = bestPen * 0.5 + 0.005;

  // Relative velocity along the normal (n points from B to A).
  const rvx = A.velocity.x - B.velocity.x;
  const rvz = A.velocity.z - B.velocity.z;
  const vn = rvx * nx + rvz * nz;
  let jn = 0;
  let jtX = 0;
  let jtZ = 0;
  if (vn < 0) {
    const restitution = gentle ? 0.05 : 0.18;
    jn = (-(1 + restitution) * vn) / 2; // per-car velocity change magnitude
    // Tangential scrub (body panels rubbing): a fraction of the sliding speed, capped by friction.
    const tx = -nz;
    const tz = nx;
    const vt = rvx * tx + rvz * tz;
    const mu = gentle ? 0.08 : 0.22;
    const jt = Math.max(-mu * jn, Math.min(mu * jn, -vt / 2));
    jtX = tx * jt;
    jtZ = tz * jt;
  }

  const dvAx = nx * jn + jtX;
  const dvAz = nz * jn + jtZ;
  const yawA = gentle ? 0 : yawKick(A, px, pz, dvAx, dvAz);
  const yawB = gentle ? 0 : yawKick(B, px, pz, -dvAx, -dvAz);
  const impact = Math.min(1, Math.abs(vn) / 12);

  A.applyContact(nx * push, nz * push, dvAx, dvAz, yawA, impact);
  B.applyContact(-nx * push, -nz * push, -dvAx, -dvAz, yawB, impact);
  return Math.max(0, -vn);
}

/** Yaw-rate change from a velocity impulse applied at world contact point (px, pz). */
function yawKick(body: ContactBody, px: number, pz: number, dvx: number, dvz: number): number {
  const fx = -Math.sin(body.simHeading);
  const fz = -Math.cos(body.simHeading);
  const rx = Math.cos(body.simHeading);
  const rz = -Math.sin(body.simHeading);
  const ox = px - body.simPos.x;
  const oz = pz - body.simPos.z;
  // Lever arm & impulse in car frame (forward, right)
  const rf = ox * fx + oz * fz;
  const rr = ox * rx + oz * rz;
  const jf = dvx * fx + dvz * fz;
  const jr = dvx * rx + dvz * rz;
  // +yaw turns the nose left: a rightward shove on the nose (rf>0, jr>0) turns it right.
  const kick = (rr * jf - rf * jr) * MASS_OVER_INERTIA * 0.55;
  return Math.max(-0.9, Math.min(0.9, kick));
}
