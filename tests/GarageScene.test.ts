import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { setStudioLamps } from '../src/game/GarageScene';
import type { CarRig } from '../src/game/GoldenHourScene';

function rigWithLamps(night: boolean) {
  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);
  const beam = new THREE.SpotLight();
  beam.visible = !night;
  const drl = new THREE.MeshStandardMaterial({ name: 'Mat_HeadlightDRL', emissiveIntensity: night ? 7 : 2.6 });
  const tail = new THREE.MeshStandardMaterial({ name: 'Mat_Taillight', emissiveIntensity: night ? 2.1 : 1.55 });
  bodyGroup.add(beam, new THREE.Mesh(new THREE.BoxGeometry(), drl), new THREE.Mesh(new THREE.BoxGeometry(), tail));
  const rig: CarRig = { root, bodyGroup, wheels: { fl: null, fr: null, rl: null, rr: null }, paintMat: null, taillightMat: tail };
  return { rig, look: () => [beam.visible, drl.emissiveIntensity, tail.emissiveIntensity] };
}

describe('garage car lamps', () => {
  it('look the same whether it is day or night outside, and are restored on the way out', () => {
    const day = rigWithLamps(false);
    const night = rigWithLamps(true);
    const before = [day.look(), night.look()];
    const restore = [setStudioLamps(day.rig), setStudioLamps(night.rig)];
    expect(day.look()).toEqual(night.look());
    restore.forEach((r) => r());
    expect([day.look(), night.look()]).toEqual(before);
  });
});
