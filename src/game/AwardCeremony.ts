import * as THREE from 'three';
import { CarRig } from './GoldenHourScene';

/** Podium step layout (metres): 2nd on the left, winner in the middle, 3rd on the right. */
export const PODIUM_STEPS = [
  { place: 2, x: -3.25, height: 0.78 },
  { place: 1, x: 0, height: 1.16 },
  { place: 3, x: 3.25, height: 0.48 },
] as const;

const STEP_WIDTH = 3.1;
const STEP_DEPTH = 5.4;

/**
 * Where the champion drives to: on the carpet in front of the podium (ceremony-local +z, toward the
 * finish line), in metres from the podium centre.
 */
export const PODIUM_SPOT_Z = STEP_DEPTH / 2 + 4.8;

const CONFETTI_COUNT = 420;
const CONFETTI_COLORS = ['#f2c118', '#ffffff', '#c40c26', '#19a7d8', '#3e8a3a', '#e8561a', '#ff7bd5'];
const FIREWORK_COLORS = ['#ffd24a', '#ff5a4f', '#7fd8ff', '#9dff7a', '#ff8cf0', '#ffffff'];

interface FireworkBurst {
  points: THREE.Points;
  velocities: Float32Array;
  age: number;
  life: number;
}

function numberTexture(text: string, accent: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#f4f1ea';
  g.fillRect(0, 0, 256, 256);
  g.fillStyle = accent;
  g.fillRect(0, 0, 256, 20);
  g.fillRect(0, 236, 256, 20);
  g.font = '700 168px "Segoe UI", system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = '#16181d';
  g.fillText(text, 128, 140);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function makeTrophy(): THREE.Group {
  const gold = new THREE.MeshStandardMaterial({
    color: '#f4c54a',
    metalness: 1,
    roughness: 0.22,
    emissive: '#6b4a00',
    emissiveIntensity: 0.25,
  });
  const base = new THREE.MeshStandardMaterial({ color: '#1b1c20', metalness: 0.3, roughness: 0.45 });
  const trophy = new THREE.Group();
  trophy.name = 'Ceremony_Trophy';

  // Cup profile (radius, height) revolved around Y.
  const profile = [
    [0.0, 0.0], [0.26, 0.0], [0.26, 0.05], [0.1, 0.1], [0.06, 0.22], [0.06, 0.38], [0.12, 0.44],
    [0.3, 0.58], [0.38, 0.8], [0.4, 0.98], [0.37, 1.0], [0.34, 0.82], [0.0, 0.62],
  ].map(([r, y]) => new THREE.Vector2(r, y));
  const cup = new THREE.Mesh(new THREE.LatheGeometry(profile, 48), gold);
  cup.position.y = 0.24;
  cup.castShadow = true;
  trophy.add(cup);

  for (const side of [-1, 1]) {
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.03, 12, 32, Math.PI * 1.25), gold);
    handle.position.set(side * 0.4, 0.24 + 0.8, 0);
    handle.rotation.z = side > 0 ? -Math.PI * 0.62 : Math.PI * 1.62;
    trophy.add(handle);
  }

  const plinth = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.34, 0.24, 32), base);
  plinth.position.y = 0.12;
  plinth.castShadow = true;
  trophy.add(plinth);

  const star = new THREE.Mesh(new THREE.OctahedronGeometry(0.11, 0), gold);
  star.position.y = 0.24 + 1.12;
  trophy.add(star);
  return trophy;
}

let spark: THREE.CanvasTexture | null = null;
/** Soft round spark for the fireworks. */
function sparkTexture(): THREE.CanvasTexture {
  if (spark) return spark;
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.35, 'rgba(255,255,255,0.75)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 32, 32);
  spark = new THREE.CanvasTexture(c);
  return spark;
}

/**
 * Kids Cup award ceremony: a three-step podium on the start straight with the champion's 911 on
 * top, a golden trophy, falling confetti and fireworks, while the camera slowly sweeps the scene.
 */
export class AwardCeremony {
  readonly root = new THREE.Group();
  active = false;
  time = 0;

  private readonly confetti: THREE.InstancedMesh;
  private readonly confettiPos: Float32Array;
  private readonly confettiVel: Float32Array;
  private readonly confettiSpin: Float32Array;
  private readonly trophy: THREE.Group;
  private readonly bursts: FireworkBurst[] = [];
  private readonly spot: THREE.SpotLight;
  private readonly fill: THREE.PointLight;
  private nextBurst = 0;
  private placedCars: Array<{ rig: CarRig; parent: THREE.Object3D | null }> = [];
  private readonly dummy = new THREE.Object3D();
  private readonly center = new THREE.Vector3();
  private yaw = 0;
  /** Called on each firework burst (for a pop sound). */
  onBurst: (() => void) | null = null;

  constructor(private readonly scene: THREE.Scene) {
    this.root.name = 'AwardCeremony';
    this.root.visible = false;

    // --- Podium ------------------------------------------------------------------
    const bodyMat = new THREE.MeshStandardMaterial({ color: '#eae6dc', roughness: 0.55, metalness: 0.05 });
    const trimMat = new THREE.MeshStandardMaterial({ color: '#c40c26', roughness: 0.4, metalness: 0.2 });
    const accents: Record<number, string> = { 1: '#d9a514', 2: '#9aa3ad', 3: '#b06a32' };
    for (const step of PODIUM_STEPS) {
      const front = new THREE.MeshStandardMaterial({ map: numberTexture(`${step.place}`, accents[step.place]), roughness: 0.6 });
      // Box faces: +x, -x, +y, -y, +z (front, facing the camera), -z
      const mats = [bodyMat, bodyMat, bodyMat, bodyMat, front, bodyMat];
      const box = new THREE.Mesh(new THREE.BoxGeometry(STEP_WIDTH, step.height, STEP_DEPTH), mats);
      box.position.set(step.x, step.height / 2, 0);
      box.castShadow = true;
      box.receiveShadow = true;
      this.root.add(box);
      const trim = new THREE.Mesh(new THREE.BoxGeometry(STEP_WIDTH + 0.04, 0.08, STEP_DEPTH + 0.04), trimMat);
      trim.position.set(step.x, step.height + 0.04, 0);
      trim.receiveShadow = true;
      this.root.add(trim);
    }
    // Red carpet leading to the podium.
    const carpet = new THREE.Mesh(
      new THREE.BoxGeometry(2.4, 9, 0.05),
      new THREE.MeshStandardMaterial({ color: '#8e0b1e', roughness: 0.9 })
    );
    carpet.rotation.x = -Math.PI / 2;
    carpet.position.set(0, 0.045, STEP_DEPTH / 2 + 4.5);
    carpet.receiveShadow = true;
    this.root.add(carpet);

    // --- Trophy --------------------------------------------------------------------
    this.trophy = makeTrophy();
    this.trophy.scale.setScalar(1.25);
    this.root.add(this.trophy);

    // --- Lights (podium spot keeps it bright at night too) -------------------------------
    this.spot = new THREE.SpotLight('#fff1d6', 60, 40, Math.PI / 5, 0.5, 1.4);
    this.spot.position.set(0, 12, 10);
    this.spot.target.position.set(0, 1, 0);
    this.root.add(this.spot, this.spot.target);
    this.fill = new THREE.PointLight('#ffd59a', 12, 18, 1.6);
    this.fill.position.set(0, 4.5, 4);
    this.root.add(this.fill);

    // --- Confetti --------------------------------------------------------------------
    const confettiGeo = new THREE.PlaneGeometry(0.12, 0.07);
    const confettiMat = new THREE.MeshStandardMaterial({
      side: THREE.DoubleSide,
      roughness: 0.5,
      metalness: 0.3,
      emissiveIntensity: 0.35,
    });
    this.confetti = new THREE.InstancedMesh(confettiGeo, confettiMat, CONFETTI_COUNT);
    this.confetti.frustumCulled = false;
    this.confettiPos = new Float32Array(CONFETTI_COUNT * 3);
    this.confettiVel = new Float32Array(CONFETTI_COUNT * 3);
    this.confettiSpin = new Float32Array(CONFETTI_COUNT * 3);
    const color = new THREE.Color();
    for (let i = 0; i < CONFETTI_COUNT; i++) {
      color.set(CONFETTI_COLORS[i % CONFETTI_COLORS.length]);
      this.confetti.setColorAt(i, color);
      this.respawnConfetti(i, true);
    }
    this.root.add(this.confetti);

    scene.add(this.root);
  }

  private respawnConfetti(i: number, anywhere: boolean): void {
    const p = this.confettiPos;
    p[i * 3] = (Math.random() - 0.5) * 16;
    p[i * 3 + 1] = anywhere ? Math.random() * 11 : 9 + Math.random() * 3;
    p[i * 3 + 2] = (Math.random() - 0.5) * 12;
    const v = this.confettiVel;
    v[i * 3] = (Math.random() - 0.5) * 0.6;
    v[i * 3 + 1] = -(0.8 + Math.random() * 0.9);
    v[i * 3 + 2] = (Math.random() - 0.5) * 0.6;
    const s = this.confettiSpin;
    s[i * 3] = Math.random() * Math.PI * 2;
    s[i * 3 + 1] = Math.random() * Math.PI * 2;
    s[i * 3 + 2] = 2 + Math.random() * 5;
  }

  /**
   * Build the scene at `center` (ground point) facing `yaw` (radians, camera side = +local z) and
   * park the three podium cars: [winner, second, third]. Cars are reparented into the ceremony
   * group; `stop()` hands them back.
   */
  start(center: THREE.Vector3, yaw: number, cars: Array<CarRig | null>, night: boolean): void {
    this.stop();
    this.center.copy(center);
    this.yaw = yaw;
    this.root.position.copy(center);
    this.root.rotation.set(0, yaw, 0);
    this.root.visible = true;
    this.active = true;
    this.time = 0;
    this.nextBurst = 0.6;
    this.spot.intensity = night ? 140 : 45;
    this.fill.intensity = night ? 26 : 8;

    const order = [1, 0, 2]; // PODIUM_STEPS order is 2nd, 1st, 3rd
    PODIUM_STEPS.forEach((step, k) => {
      const rig = cars[order[k]];
      if (!rig) return;
      this.placedCars.push({ rig, parent: rig.root.parent });
      this.root.add(rig.root);
      rig.root.visible = true;
      // Cars face the camera (+z) at an angle so the 911 silhouette reads.
      rig.root.position.set(step.x, step.height + 0.08, 0.2);
      rig.root.rotation.set(0, Math.PI + (step.place === 1 ? 0.24 : step.place === 2 ? 0.32 : -0.32), 0);
      rig.bodyGroup.rotation.set(0, 0, 0);
      for (const w of [rig.wheels.fl, rig.wheels.fr]) if (w) w.rotation.y = 0;
    });

    const winner = PODIUM_STEPS[1];
    this.trophy.position.set(winner.x, winner.height + 1.95, 0.6);
    for (const b of this.bursts) this.root.remove(b.points);
    this.bursts.length = 0;
  }

  /** Hand the cars back to their original parents and hide the ceremony. */
  stop(): void {
    for (const { rig, parent } of this.placedCars) {
      (parent ?? this.scene).add(rig.root);
    }
    this.placedCars = [];
    for (const b of this.bursts) {
      this.root.remove(b.points);
      b.points.geometry.dispose();
      (b.points.material as THREE.Material).dispose();
    }
    this.bursts.length = 0;
    this.root.visible = false;
    this.active = false;
  }

  /** World-space point the ceremony is centred on (for shadow focus). */
  getFocus(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.center).setY(this.center.y + 1.2);
  }

  private spawnBurst(): void {
    const n = 140;
    const pos = new Float32Array(n * 3);
    const vel = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const origin = new THREE.Vector3((Math.random() - 0.5) * 26, 14 + Math.random() * 9, -14 - Math.random() * 10);
    const c = new THREE.Color(FIREWORK_COLORS[Math.floor(Math.random() * FIREWORK_COLORS.length)]);
    const c2 = new THREE.Color(FIREWORK_COLORS[Math.floor(Math.random() * FIREWORK_COLORS.length)]);
    const speed = 7 + Math.random() * 4;
    for (let i = 0; i < n; i++) {
      const u = Math.random() * 2 - 1;
      const th = Math.random() * Math.PI * 2;
      const r = Math.sqrt(1 - u * u);
      const sp = speed * (0.75 + Math.random() * 0.25);
      vel[i * 3] = r * Math.cos(th) * sp;
      vel[i * 3 + 1] = u * sp;
      vel[i * 3 + 2] = r * Math.sin(th) * sp;
      pos[i * 3] = origin.x;
      pos[i * 3 + 1] = origin.y;
      pos[i * 3 + 2] = origin.z;
      const cc = i % 3 === 0 ? c2 : c;
      col[i * 3] = cc.r;
      col[i * 3 + 1] = cc.g;
      col[i * 3 + 2] = cc.b;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const mat = new THREE.PointsMaterial({
        map: sparkTexture(),
      size: 0.55,
      vertexColors: true,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    const points = new THREE.Points(geo, mat);
    points.frustumCulled = false;
    this.root.add(points);
    this.bursts.push({ points, velocities: vel, age: 0, life: 1.9 + Math.random() * 0.5 });
    this.onBurst?.();
  }

  /** Animate confetti, fireworks and the trophy, and fly the camera around the podium. */
  update(dt: number, camera: THREE.PerspectiveCamera): void {
    if (!this.active) return;
    this.time += dt;
    const t = this.time;

    // Trophy spins and bobs above the winner.
    const winner = PODIUM_STEPS[1];
    this.trophy.rotation.y = t * 1.1;
    this.trophy.position.y = winner.height + 1.95 + Math.sin(t * 2.0) * 0.08;

    // Confetti flutter.
    const p = this.confettiPos;
    const v = this.confettiVel;
    const s = this.confettiSpin;
    for (let i = 0; i < CONFETTI_COUNT; i++) {
      const k = i * 3;
      p[k] += (v[k] + Math.sin(t * 2.3 + i) * 0.35) * dt;
      p[k + 1] += v[k + 1] * dt;
      p[k + 2] += (v[k + 2] + Math.cos(t * 1.9 + i * 0.7) * 0.35) * dt;
      s[k] += s[k + 2] * dt;
      s[k + 1] += s[k + 2] * 0.6 * dt;
      if (p[k + 1] < 0.05) this.respawnConfetti(i, false);
      this.dummy.position.set(p[k], p[k + 1], p[k + 2]);
      this.dummy.rotation.set(s[k], s[k + 1], 0);
      this.dummy.updateMatrix();
      this.confetti.setMatrixAt(i, this.dummy.matrix);
    }
    this.confetti.instanceMatrix.needsUpdate = true;

    // Fireworks.
    if (t >= this.nextBurst) {
      this.spawnBurst();
      this.nextBurst = t + 0.55 + Math.random() * 0.7;
    }
    for (let b = this.bursts.length - 1; b >= 0; b--) {
      const burst = this.bursts[b];
      burst.age += dt;
      const attr = burst.points.geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      const drag = Math.exp(-1.6 * dt);
      for (let i = 0; i < arr.length; i += 3) {
        burst.velocities[i] *= drag;
        burst.velocities[i + 1] = burst.velocities[i + 1] * drag - 3.2 * dt;
        burst.velocities[i + 2] *= drag;
        arr[i] += burst.velocities[i] * dt;
        arr[i + 1] += burst.velocities[i + 1] * dt;
        arr[i + 2] += burst.velocities[i + 2] * dt;
      }
      attr.needsUpdate = true;
      const f = burst.age / burst.life;
      (burst.points.material as THREE.PointsMaterial).opacity = Math.max(0, 1 - f * f);
      if (burst.age >= burst.life) {
        this.root.remove(burst.points);
        burst.points.geometry.dispose();
        (burst.points.material as THREE.Material).dispose();
        this.bursts.splice(b, 1);
      }
    }

    // Camera: swoop in from wide, then sway gently in front of the podium.
    const intro = THREE.MathUtils.smoothstep(t, 0, 4.5);
    const dist = THREE.MathUtils.lerp(24, 12.5, intro);
    const height = THREE.MathUtils.lerp(7.5, 3.4, intro);
    const sway = Math.sin(t * 0.22) * 0.42 + (1 - intro) * 0.6;
    const local = new THREE.Vector3(Math.sin(sway) * dist, height, Math.cos(sway) * dist);
    local.applyAxisAngle(new THREE.Vector3(0, 1, 0), this.yaw).add(this.center);
    camera.position.copy(local);
    const look = new THREE.Vector3(0, 1.9, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), this.yaw).add(this.center);
    camera.lookAt(look);
  }
}
