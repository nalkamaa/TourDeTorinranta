import * as THREE from 'three';
import type { StickerSlot } from './Garage';
import type { CarRig } from './GoldenHourScene';

const TURN_SEC = 12;
/** How long the camera rests on a sticker spot before it starts circling again. */
const FOCUS_HOLD_SEC = 4;

/** Camera spot for each sticker place: angle around the car (0 = behind it), height and distance. */
const FOCUS: Record<StickerSlot, { angle: number; height: number; radius: number }> = {
  doors: { angle: Math.PI * 0.55, height: 1.5, radius: 6.2 },
  hood: { angle: Math.PI * 0.94, height: 3.6, radius: 5.8 },
  roof: { angle: Math.PI * 0.06, height: 4.7, radius: 5.4 },
};
const CIRCLE = { height: 2, radius: 7.6 };

/**
 * Give the car's own lamps a fixed look: outdoors they differ between day and night (beam on or off,
 * brighter lenses, brake lights). Returns a function that puts everything back.
 */
export function setStudioLamps(rig: CarRig): () => void {
  const undo: Array<() => void> = [];
  rig.bodyGroup.traverse((o) => {
    if ((o as THREE.SpotLight).isSpotLight) {
      const was = o.visible;
      o.visible = false;
      undo.push(() => (o.visible = was));
    }
    const mat = (o as THREE.Mesh).isMesh ? (o as THREE.Mesh).material : null;
    for (const m of Array.isArray(mat) ? mat : mat ? [mat] : []) {
      const glow = m.name === 'Mat_Taillight' ? 1.55 : m.name === 'Mat_HeadlightDRL' || m.name === 'Mat_Headlight' ? 2.6 : null;
      if (glow === null) continue;
      const std = m as THREE.MeshStandardMaterial;
      const was = std.emissiveIntensity;
      std.emissiveIntensity = glow;
      undo.push(() => (std.emissiveIntensity = was));
    }
  });
  // Last change first, in case two meshes share a material.
  return () => undo.reverse().forEach((f) => f());
}

/** The garage: its own small studio, so the city's night, snow and fog never change how the car looks here. */
/** What the paint mirrors: a dark hall with long softboxes, the way car studios are lit. */
function buildSoftboxStudio(): THREE.Scene {
  const studio = new THREE.Scene();
  const box = (w: number, h: number, d: number, pos: [number, number, number], color: string, gain: number): void => {
    const mat = new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(gain), side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.set(...pos);
    studio.add(mesh);
  };
  box(24, 10, 24, [0, 4.9, 0], '#262b3a', 0.55);
  box(23.8, 0.1, 23.8, [0, 0, 0], '#2a2d36', 0.5);
  // One big lamp over the roof and a long strip on either side of it.
  box(2.6, 0.1, 8.5, [0, 7.4, 0], '#fff4e4', 9);
  box(0.7, 0.1, 10, [-4.6, 6.2, 0], '#e4edff', 10);
  box(0.7, 0.1, 10, [4.6, 6.2, 0], '#fff0dc', 10);
  // Low walls of light at the ends give the nose and tail an edge.
  box(7, 1.1, 0.1, [0, 3.2, -10.5], '#fff4e4', 3.2);
  box(7, 1.1, 0.1, [0, 3.2, 10.5], '#dfe9ff', 3.2);
  return studio;
}

/** Painted concrete with the lamps' pool of light in the middle. */
function studioFloorTexture(): THREE.CanvasTexture {
  const size = 1024;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, '#565b6b');
  grad.addColorStop(0.1, '#4b5060');
  grad.addColorStop(0.22, '#31364a');
  grad.addColorStop(0.42, '#1d2030');
  grad.addColorStop(1, '#1a1d2b');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  // Fine grain also hides banding in the gradient.
  const img = g.getImageData(0, 0, size, size);
  let seed = 7;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 16807) % 2147483647;
    const n = (seed / 2147483647 - 0.5) * 7;
    img.data[i] += n;
    img.data[i + 1] += n;
    img.data[i + 2] += n;
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

export class GarageScene {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(36, 1, 0.1, 60);
  private rig: CarRig | null = null;
  private home: THREE.Object3D | null = null;
  private savedExposure = 1;
  private restoreLamps: (() => void) | null = null;
  private angle = Math.PI * 0.75;
  private height = CIRCLE.height;
  private radius = CIRCLE.radius;
  private focusSlot: StickerSlot | null = null;
  private focusLeft = 0;

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const studio = buildSoftboxStudio();
    this.scene.environment = pmrem.fromScene(studio, 0.012).texture;
    this.scene.environmentIntensity = 0.74;
    studio.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    });
    pmrem.dispose();
    this.scene.background = new THREE.Color('#1a1d2b');
    this.scene.fog = new THREE.Fog('#1a1d2b', 9, 22);

    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(24, 48),
      new THREE.MeshStandardMaterial({ map: studioFloorTexture(), roughness: 0.62, metalness: 0, envMapIntensity: 0.35 })
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(3.08, 3.13, 128),
      new THREE.MeshBasicMaterial({ color: '#ffae42' })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.01;

    const key = new THREE.DirectionalLight('#fff1dc', 1.7);
    key.position.set(3.5, 6, -3);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.left = key.shadow.camera.bottom = -4;
    key.shadow.camera.right = key.shadow.camera.top = 4;
    key.shadow.camera.far = 14;
    key.shadow.bias = -0.0008;
    key.shadow.normalBias = 0.02;
    const rim = new THREE.DirectionalLight('#8fb4ff', 0.6);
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
    this.restoreLamps = setStudioLamps(rig);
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
    this.restoreLamps?.();
    this.restoreLamps = null;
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
    this.camera.setViewOffset(w, h, 0, h * 0.23, w, h);
    this.renderer.setRenderTarget(null);
    // The street pipeline tone-maps by itself; here the renderer does it.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;
    this.renderer.render(this.scene, this.camera);
    this.renderer.toneMapping = THREE.NoToneMapping;
  }
}
