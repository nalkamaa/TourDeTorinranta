import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { StickerSlot } from './Garage';
import type { CarRig } from './GoldenHourScene';

const TURN_SEC = 12;
/** How long the camera rests on a sticker spot before it starts circling again. */
const FOCUS_HOLD_SEC = 4;

/** Camera spot for each sticker place: angle around the car (0 = behind it), height and distance. */
const FOCUS: Record<StickerSlot, { angle: number; height: number; radius: number }> = {
  doors: { angle: Math.PI * 0.55, height: 1.3, radius: 5 },
  hood: { angle: Math.PI * 0.94, height: 2.9, radius: 4.8 },
  roof: { angle: Math.PI * 0.06, height: 3.9, radius: 4.6 },
};
const CIRCLE = { height: 1.7, radius: 6 };

/** The garage: its own small studio, so the city's night, snow and fog never change how the car looks here. */
export class GarageScene {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(36, 1, 0.1, 60);
  private rig: CarRig | null = null;
  private home: THREE.Object3D | null = null;
  private savedExposure = 1;
  private angle = Math.PI * 0.75;
  private height = CIRCLE.height;
  private radius = CIRCLE.radius;
  private focusSlot: StickerSlot | null = null;
  private focusLeft = 0;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.75;
    pmrem.dispose();
    this.scene.background = new THREE.Color('#1a1d2b');
    this.scene.fog = new THREE.Fog('#1a1d2b', 9, 22);

    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(24, 48),
      new THREE.MeshStandardMaterial({ color: '#3a3f52', roughness: 0.55, metalness: 0.1 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(3.05, 3.15, 72),
      new THREE.MeshBasicMaterial({ color: '#ffae42' })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.01;

    const key = new THREE.DirectionalLight('#fff1dc', 2.2);
    key.position.set(3.5, 6, -3);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.left = key.shadow.camera.bottom = -4;
    key.shadow.camera.right = key.shadow.camera.top = 4;
    key.shadow.camera.far = 14;
    key.shadow.bias = -0.0008;
    key.shadow.normalBias = 0.02;
    const rim = new THREE.DirectionalLight('#8fb4ff', 1.1);
    rim.position.set(-4, 3, 4);
    this.scene.add(floor, ring, key, rim);
  }

  /** Bring the player's car in. */
  enter(rig: CarRig): void {
    if (this.rig) return;
    this.rig = rig;
    this.home = rig.root.parent;
    this.savedExposure = this.renderer.toneMappingExposure;
    this.renderer.toneMappingExposure = 1.04;
    this.scene.add(rig.root);
    rig.root.position.set(0, 0, 0);
    rig.root.rotation.set(0, 0, 0);
    rig.bodyGroup.rotation.set(0, 0, 0);
    for (const w of Object.values(rig.wheels)) w?.rotation.set(0, 0, 0);
    this.focus(null);
  }

  /** Put the car back where it came from (its pose is the caller's to restore). */
  exit(): void {
    if (!this.rig) return;
    this.home?.add(this.rig.root);
    this.renderer.toneMappingExposure = this.savedExposure;
    this.rig = null;
    this.home = null;
  }

  /** Turn the camera to a sticker place for a moment (null: keep circling). */
  focus(slot: StickerSlot | null): void {
    this.focusSlot = slot;
    this.focusLeft = slot ? FOCUS_HOLD_SEC : 0;
  }

  render(dt: number): void {
    const spot = this.focusSlot ? FOCUS[this.focusSlot] : null;
    const ease = 1 - Math.exp(-dt * 4);
    if (spot) {
      const delta = THREE.MathUtils.euclideanModulo(spot.angle - this.angle + Math.PI, Math.PI * 2) - Math.PI;
      this.angle += delta * ease;
      this.focusLeft -= dt;
      if (this.focusLeft <= 0) this.focusSlot = null;
    } else {
      this.angle += (dt * Math.PI * 2) / TURN_SEC;
    }
    this.height += ((spot?.height ?? CIRCLE.height) - this.height) * ease;
    this.radius += ((spot?.radius ?? CIRCLE.radius) - this.radius) * ease;

    const w = window.innerWidth;
    const h = window.innerHeight;
    this.camera.aspect = w / h;
    // Narrow windows: step back so the whole car stays in view.
    const back = Math.max(1, 1.5 / this.camera.aspect);
    this.camera.position.set(
      Math.sin(this.angle) * this.radius * back,
      this.height * back,
      Math.cos(this.angle) * this.radius * back
    );
    this.camera.lookAt(0, 0.6, 0);
    // The panel covers the bottom of the screen: show the car in the free area above it.
    this.camera.setViewOffset(w, h, 0, h * 0.2, w, h);
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.scene, this.camera);
  }
}
