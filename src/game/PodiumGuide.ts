import * as THREE from 'three';

/** Track distance (m past the finish line) of the podium: far enough to brake for it from race speed. */
export const PODIUM_TRACK_DISTANCE_M = 200;
/** The champion stops within this many metres (ground plane) of the marked spot... */
export const PODIUM_ARRIVE_M = 4.5;
/** ...at or below this speed (m/s); faster, and the drive goes on to the marker or past it. */
export const PODIUM_ARRIVE_SPEED_MS = 12;
/** Seconds stopped (below walking pace) before the ceremony starts on its own. */
export const PODIUM_STUCK_S = 6;
/** Seconds allowed for the drive before the ceremony starts on its own. */
export const PODIUM_MAX_S = 90;

/**
 * True when the champion has stopped at the marker, driven past it (so the car never runs into the
 * podium), got stuck, or run out of time.
 */
export function podiumDriveDone(
  distanceM: number,
  speedMs: number,
  passedSpot: boolean,
  stuckS: number,
  elapsedS: number
): boolean {
  const arrived = distanceM <= PODIUM_ARRIVE_M && speedMs <= PODIUM_ARRIVE_SPEED_MS;
  return arrived || passedSpot || stuckS >= PODIUM_STUCK_S || elapsedS >= PODIUM_MAX_S;
}

/** Accumulate stopped time: resets as soon as the car moves at walking pace or faster. */
export function nextStuckTime(stuckS: number, speedMs: number, dt: number): number {
  return speedMs < 1.0 ? stuckS + dt : 0;
}

/**
 * Glowing marker on the start straight in front of the award podium, with chevrons on the road
 * pointing the champion towards it. Placed in world space; `yaw` matches the ceremony layout.
 */
export class PodiumGuide {
  readonly root = new THREE.Group();
  private readonly ring: THREE.Mesh;
  private readonly disc: THREE.Mesh;
  private readonly beam: THREE.Mesh;
  private readonly chevrons: THREE.Mesh[] = [];
  private time = 0;

  constructor(scene: THREE.Scene) {
    this.root.name = 'PodiumGuide';
    this.root.visible = false;

    const gold = (opacity: number, blending?: THREE.Blending) =>
      new THREE.MeshBasicMaterial({
        color: '#ffd24a',
        transparent: true,
        opacity,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending,
      });

    this.ring = new THREE.Mesh(new THREE.RingGeometry(1.7, 2.1, 56), gold(0.95));
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.position.y = 0.06;
    this.disc = new THREE.Mesh(new THREE.CircleGeometry(1.7, 56), gold(0.2));
    this.disc.rotation.x = -Math.PI / 2;
    this.disc.position.y = 0.05;
    this.beam = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 1.1, 14, 24, 1, true), gold(0.2, THREE.AdditiveBlending));
    this.beam.position.y = 7;
    this.root.add(this.ring, this.disc, this.beam);

    // Chevron pointing along -z (toward the podium) once laid flat.
    const shape = new THREE.Shape();
    shape.moveTo(0, 0.9);
    shape.lineTo(1.1, -0.3);
    shape.lineTo(0.7, -0.6);
    shape.lineTo(0, 0.2);
    shape.lineTo(-0.7, -0.6);
    shape.lineTo(-1.1, -0.3);
    shape.closePath();
    const chevronGeo = new THREE.ShapeGeometry(shape);
    for (const z of [11, 14.5, 18]) {
      const chevron = new THREE.Mesh(chevronGeo, gold(0.6));
      chevron.rotation.x = -Math.PI / 2;
      chevron.position.set(0, 0.07, z);
      this.chevrons.push(chevron);
      this.root.add(chevron);
    }

    scene.add(this.root);
  }

  /** Put the marker at ground point `spot`, facing `yaw` (local +z points back toward the finish). */
  place(spot: THREE.Vector3, yaw: number): void {
    this.root.position.copy(spot);
    this.root.rotation.set(0, yaw, 0);
    this.time = 0;
    this.root.visible = true;
  }

  hide(): void {
    this.root.visible = false;
  }

  update(dt: number): void {
    if (!this.root.visible) return;
    this.time += dt;
    const pulse = 0.5 + 0.5 * Math.sin(this.time * 4);
    this.ring.scale.setScalar(1 + 0.05 * pulse);
    (this.ring.material as THREE.MeshBasicMaterial).opacity = 0.6 + 0.35 * pulse;
    (this.beam.material as THREE.MeshBasicMaterial).opacity = 0.12 + 0.12 * pulse;
    this.chevrons.forEach((c, i) => {
      const wave = 0.5 + 0.5 * Math.sin(this.time * 5 - i * 1.1);
      (c.material as THREE.MeshBasicMaterial).opacity = 0.25 + 0.65 * wave;
    });
  }
}
