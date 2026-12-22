import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { CarStickers } from '../src/game/CarStickers';
import type { StickerSlot } from '../src/game/Garage';
import type { CarRig } from '../src/game/GoldenHourScene';
import { cloneCarRig } from '../src/game/OpponentCars';

/** Box-shaped car about the size of the 911: nose towards -z, roof block on top. */
function boxRig(): CarRig {
  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  bodyGroup.name = 'CarBodyGroup';
  root.add(bodyGroup);
  const paint = new THREE.MeshStandardMaterial({ name: 'Mat_CarPaint' });
  const glass = new THREE.MeshStandardMaterial({ name: 'Mat_Glass' });
  const lower = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.7, 4.5), paint);
  lower.position.y = 0.45;
  const roof = new THREE.Mesh(new THREE.BoxGeometry(1.2, 0.45, 1.6), paint);
  roof.position.set(0, 1.02, 0.2);
  const windows = new THREE.Mesh(new THREE.BoxGeometry(1.22, 0.3, 1.62), glass);
  windows.position.set(0, 1.0, 0.2);
  bodyGroup.add(lower, roof, windows);
  return { root, bodyGroup, wheels: { fl: null, fr: null, rl: null, rr: null }, paintMat: paint, taillightMat: null };
}

const NONE: Record<StickerSlot, string | null> = { doors: null, hood: null, roof: null };
const stickerMeshes = (o: THREE.Object3D) => {
  const out: THREE.Mesh[] = [];
  o.traverse((c) => {
    if (c.userData.isSticker) out.push(c as THREE.Mesh);
  });
  return out;
};
const make = (rig: CarRig) => new CarStickers(rig, () => new THREE.Texture());

describe('CarStickers', () => {
  it('puts a sticker on both doors, one on the hood and one on the roof: four meshes at most', () => {
    const rig = boxRig();
    const stickers = make(rig);
    stickers.set({ ...NONE, doors: 'bolt' });
    expect(stickerMeshes(rig.root)).toHaveLength(2);
    stickers.set({ ...NONE, hood: 'bolt' });
    expect(stickerMeshes(rig.root)).toHaveLength(1);
    stickers.set({ doors: 'bolt', hood: 'star', roof: 'bolt' });
    const meshes = stickerMeshes(rig.root);
    expect(meshes).toHaveLength(4);
    for (const m of meshes) expect(m.geometry.attributes.position.count).toBeGreaterThan(0);
  });

  it('removes a cleared sticker and frees its geometry', () => {
    const rig = boxRig();
    const stickers = make(rig);
    stickers.set({ ...NONE, roof: 'star' });
    const dispose = vi.spyOn(stickerMeshes(rig.root)[0].geometry, 'dispose');
    stickers.set(NONE);
    expect(stickerMeshes(rig.root)).toHaveLength(0);
    expect(dispose).toHaveBeenCalled();
  });

  it('keeps unchanged stickers as they are', () => {
    const rig = boxRig();
    const stickers = make(rig);
    stickers.set({ ...NONE, hood: 'star' });
    const before = stickerMeshes(rig.root)[0];
    stickers.set({ ...NONE, hood: 'star', roof: 'bolt' });
    expect(stickerMeshes(rig.root)).toContain(before);
  });

  it('door pictures read left to right on both sides (not mirrored)', () => {
    const rig = boxRig();
    make(rig).set({ ...NONE, doors: 'seven' });
    const doors = stickerMeshes(rig.root);
    const sides = doors.map((m) => {
      const pos = m.geometry.attributes.position;
      const uv = m.geometry.attributes.uv;
      const side = Math.sign(pos.getX(0));
      // Standing beside the car and facing it, the viewer's right is -z on the +x side and +z on the -x side.
      const right = (i: number) => (side > 0 ? -pos.getZ(i) : pos.getZ(i));
      let a = 0;
      let b = 0;
      for (let i = 0; i < pos.count; i++) {
        if (right(i) < right(a)) a = i;
        if (right(i) > right(b)) b = i;
      }
      expect(uv.getX(b)).toBeGreaterThan(uv.getX(a));
      return side;
    });
    expect(sides.sort()).toEqual([-1, 1]);
  });

  it('stays on the outside: no triangle faces away from its slot', () => {
    const rig = boxRig();
    make(rig).set({ ...NONE, hood: 'star', roof: 'star' });
    for (const m of stickerMeshes(rig.root)) {
      const n = m.geometry.attributes.normal;
      for (let i = 0; i < n.count; i++) expect(n.getY(i)).toBeGreaterThan(0.2);
    }
  });

  it('lands in the same place wherever the car is parked', () => {
    const at = (x: number) => {
      const rig = boxRig();
      rig.root.position.set(x, 3, -x);
      rig.root.rotation.y = x / 100;
      make(rig).set({ ...NONE, hood: 'star' });
      const g = stickerMeshes(rig.root)[0].geometry;
      g.computeBoundingBox();
      return g.boundingBox!.getCenter(new THREE.Vector3());
    };
    expect(at(250).distanceTo(at(0))).toBeLessThan(0.01);
  });

  it('rivals cloned before dressing the car stay clean', () => {
    const rig = boxRig();
    const rival = cloneCarRig(rig, '#ffffff');
    make(rig).set({ doors: 'bolt', hood: 'bolt', roof: 'bolt' });
    expect(stickerMeshes(rival.root)).toHaveLength(0);
  });
});
