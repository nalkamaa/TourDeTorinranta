import * as THREE from 'three';
import { DecalGeometry } from 'three/examples/jsm/geometries/DecalGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { STICKER_SLOTS, StickerSlot } from './Garage';
import type { CarRig } from './GoldenHourScene';
import { drawSticker } from './StickerArt';

/** Where a sticker is projected from, in car space (nose = -z, ground = y 0). */
interface Projector {
  center: [number, number, number];
  /** Outward direction of the panel. */
  normal: [number, number, number];
  /** Which way the top of the picture points. */
  up: [number, number, number];
  size: number;
  depth: number;
}

const DOOR = { up: [0, 1, 0], size: 0.52, depth: 0.5 } as const;
const PROJECTORS: Record<StickerSlot, Projector[]> = {
  doors: [
    { ...DOOR, up: [0, 1, 0], center: [-0.9, 0.56, 0.05], normal: [-1, 0, 0] },
    { ...DOOR, up: [0, 1, 0], center: [0.9, 0.56, 0.05], normal: [1, 0, 0] },
  ],
  hood: [{ center: [0, 0.78, -1.45], normal: [0, 1, -0.2], up: [0, 0, 1], size: 0.72, depth: 0.5 }],
  roof: [{ center: [0, 1.25, 0.02], normal: [0, 1, 0], up: [0, 0, -1], size: 0.7, depth: 0.3 }],
};

/** Triangles turned further than this from the projector are dropped (door edges, inner panels). */
const MIN_FACING = 0.35;
/** Lift above the paint (m) so the sticker never flickers through it. */
const LIFT = 0.003;

function projectorRotation(p: Projector): THREE.Euler {
  const z = new THREE.Vector3(...p.normal).normalize();
  const x = new THREE.Vector3(...p.up).cross(z).normalize();
  const y = z.clone().cross(x);
  return new THREE.Euler().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
}

/** Keep the triangles that face the projector and lift them slightly off the panel. */
function outerSkin(geo: THREE.BufferGeometry, normal: THREE.Vector3): THREE.BufferGeometry | null {
  const pos = geo.attributes.position;
  if (!pos || pos.count === 0) return null;
  const nor = geo.attributes.normal;
  const uv = geo.attributes.uv;
  const p: number[] = [];
  const n: number[] = [];
  const t: number[] = [];
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i += 3) {
    let faces = true;
    for (let k = i; k < i + 3; k++) faces &&= v.fromBufferAttribute(nor, k).dot(normal) > MIN_FACING;
    if (!faces) continue;
    for (let k = i; k < i + 3; k++) {
      p.push(pos.getX(k) + nor.getX(k) * LIFT, pos.getY(k) + nor.getY(k) * LIFT, pos.getZ(k) + nor.getZ(k) * LIFT);
      n.push(nor.getX(k), nor.getY(k), nor.getZ(k));
      t.push(uv.getX(k), uv.getY(k));
    }
  }
  if (p.length === 0) return null;
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(n, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(t, 2));
  return out;
}

function stickerTexture(id: string): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  drawSticker(canvas.getContext('2d')!, id, 512);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** The player's garage stickers, wrapped onto the painted body panels. */
export class CarStickers {
  private readonly current: Record<StickerSlot, string | null> = { doors: null, hood: null, roof: null };
  private readonly meshes: Record<StickerSlot, THREE.Mesh[]> = { doors: [], hood: [], roof: [] };
  private readonly materials = new Map<string, THREE.MeshStandardMaterial>();

  constructor(
    private readonly rig: CarRig,
    private readonly textureFor: (id: string) => THREE.Texture = stickerTexture
  ) {}

  /** Show these stickers; only slots that changed are rebuilt. */
  set(stickers: Record<StickerSlot, string | null>): void {
    for (const slot of STICKER_SLOTS) {
      const id = stickers[slot];
      if (id === this.current[slot]) continue;
      this.current[slot] = id;
      for (const m of this.meshes[slot]) {
        m.removeFromParent();
        m.geometry.dispose();
      }
      this.meshes[slot] = id ? PROJECTORS[slot].flatMap((p) => this.project(p, id)) : [];
      if (this.meshes[slot].length) this.rig.bodyGroup.add(...this.meshes[slot]);
    }
  }

  private project(p: Projector, id: string): THREE.Mesh[] {
    const rotation = projectorRotation(p);
    const center = new THREE.Vector3(...p.center);
    const size = new THREE.Vector3(p.size, p.size, p.depth);
    const normal = new THREE.Vector3(...p.normal).normalize();
    const parts: THREE.BufferGeometry[] = [];
    for (const panel of this.panels()) {
      const decal = new DecalGeometry(panel, center, rotation, size);
      const skin = outerSkin(decal, normal);
      decal.dispose();
      if (skin) parts.push(skin);
    }
    if (parts.length === 0) return [];
    const mesh = new THREE.Mesh(mergeGeometries(parts), this.materialFor(id));
    for (const g of parts) g.dispose();
    mesh.name = 'CarSticker';
    mesh.userData.isSticker = true;
    mesh.receiveShadow = true;
    return [mesh];
  }

  /** Painted body meshes as stand-ins placed in car space, so the pose of the car doesn't matter. */
  private panels(): THREE.Mesh[] {
    const { bodyGroup } = this.rig;
    bodyGroup.updateWorldMatrix(true, true);
    const toCar = bodyGroup.matrixWorld.clone().invert();
    const out: THREE.Mesh[] = [];
    bodyGroup.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || Array.isArray(mesh.material) || mesh.material.name !== 'Mat_CarPaint') return;
      const panel = new THREE.Mesh(mesh.geometry, mesh.material);
      panel.matrixWorld.multiplyMatrices(toCar, mesh.matrixWorld);
      out.push(panel);
    });
    return out;
  }

  private materialFor(id: string): THREE.MeshStandardMaterial {
    let mat = this.materials.get(id);
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({
        name: 'Mat_Sticker',
        map: this.textureFor(id),
        transparent: true,
        depthWrite: false,
        roughness: 0.35,
        metalness: 0,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      this.materials.set(id, mat);
    }
    return mat;
  }
}
