import * as THREE from 'three';
import { CarRig, PaintOption } from './GoldenHourScene';
import { DriverPersonality } from './RaceAI';
import { PorschePhysics } from './PorschePhysics';
import { taillightIntensity } from './CarLights';

/**
 * Factory 992 GT3 colours for the opponent field. Each opponent takes the next colour that is
 * clearly different from the player's current paint, so every car on track reads at a glance.
 */
export const OPPONENT_PAINTS: PaintOption[] = [
  { name: 'Racing Yellow', hex: '#f2c118' },
  { name: 'Shark Blue', hex: '#1f5fd1' },
  { name: 'Python Green', hex: '#3e8a3a' },
  { name: 'Lava Orange', hex: '#e8561a' },
  { name: 'GT Silver', hex: '#a6acb5' },
  { name: 'Miami Blue', hex: '#19a7d8' },
  { name: 'Chalk', hex: '#d8d4c8' },
  { name: 'Gentian Blue', hex: '#14387d' },
  { name: 'Guards Red', hex: '#c40c26' },
];

export interface OpponentProfile {
  id: string;
  name: string;
  personality: DriverPersonality;
}

/** Fixed opponent roster: fastest first. Skill is a fraction of the theoretical pace. */
export const OPPONENT_ROSTER: OpponentProfile[] = [
  { id: 'ai1', name: 'Aino', personality: { skill: 0.985, laneBias: -0.3, aggression: 0.8, seed: 11 } },
  { id: 'ai2', name: 'Eetu', personality: { skill: 0.972, laneBias: 0.4, aggression: 0.6, seed: 23 } },
  { id: 'ai3', name: 'Veera', personality: { skill: 0.958, laneBias: 0.0, aggression: 0.7, seed: 37 } },
  { id: 'ai4', name: 'Onni', personality: { skill: 0.945, laneBias: 0.5, aggression: 0.45, seed: 41 } },
  { id: 'ai5', name: 'Lumi', personality: { skill: 0.932, laneBias: -0.5, aggression: 0.55, seed: 59 } },
];

function colorDistance(a: string, b: string): number {
  const ca = new THREE.Color(a);
  const cb = new THREE.Color(b);
  return Math.hypot(ca.r - cb.r, ca.g - cb.g, ca.b - cb.b);
}

/** Pick `count` opponent colours that all differ clearly from the player's paint. */
export function pickOpponentPaints(playerHex: string, count: number): PaintOption[] {
  const picks = OPPONENT_PAINTS.filter((p) => colorDistance(p.hex, playerHex) > 0.18);
  return picks.slice(0, count);
}

/** Copy physics pose (body attitude, steering, wheel spin) onto a car rig. */
export function syncRigFromPhysics(rig: CarRig, physics: PorschePhysics): void {
  rig.root.position.copy(physics.position);
  rig.root.rotation.set(0, physics.yaw, 0);
  rig.bodyGroup.rotation.set(physics.pitch, 0, physics.roll);
  const { fl, fr, rl, rr } = rig.wheels;
  if (fl) {
    fl.rotation.y = physics.steerAngle;
    fl.rotation.x = physics.wheelSpin;
  }
  if (fr) {
    fr.rotation.y = physics.steerAngle;
    fr.rotation.x = physics.wheelSpin;
  }
  if (rl) rl.rotation.x = physics.wheelSpin;
  if (rr) rr.rotation.x = physics.wheelSpin;
}

/**
 * Clone the player's fully-dressed 911 rig (same Blender mesh & PBR materials) with its own paint
 * and tail-light materials. Lights and FX sprites are stripped: opponents don't need headlight
 * spotlights, which would cost a shadowless light pass per car.
 */
export function cloneCarRig(source: CarRig, paintHex: string): CarRig {
  const root = source.root.clone(true) as THREE.Group;
  root.userData.isOpponentCar = true;

  const strip: THREE.Object3D[] = [];
  root.traverse((child) => {
    if ((child as THREE.Light).isLight || (child as THREE.Sprite).isSprite || child.userData?.isVisualFX) {
      strip.push(child);
    }
  });
  for (const item of strip) item.parent?.remove(item);

  let paintMat: THREE.MeshStandardMaterial | null = null;
  let taillightMat: THREE.MeshStandardMaterial | null = null;
  const remap = new Map<THREE.Material, THREE.Material>();
  root.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    const swap = (m: THREE.Material): THREE.Material => {
      if (m.name !== 'Mat_CarPaint' && m.name !== 'Mat_Taillight') return m;
      let copy = remap.get(m);
      if (!copy) {
        copy = m.clone();
        remap.set(m, copy);
        if (m.name === 'Mat_CarPaint') {
          paintMat = copy as THREE.MeshStandardMaterial;
          paintMat.color.set(paintHex);
        } else {
          taillightMat = copy as THREE.MeshStandardMaterial;
        }
      }
      return copy;
    };
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
  });

  const find = (name: string) => root.getObjectByName(name) ?? null;
  const bodyGroup = (root.getObjectByName(source.bodyGroup.name) as THREE.Group | undefined) ?? (root.children[0] as THREE.Group);

  return {
    root,
    bodyGroup,
    wheels: { fl: find('Wheel_FL'), fr: find('Wheel_FR'), rl: find('Wheel_RL'), rr: find('Wheel_RR') },
    paintMat,
    taillightMat,
  };
}

/** Brake-light glow matching the player car's tail-light behaviour. */
export function setTaillights(rig: CarRig, braking: boolean, night = false): void {
  if (!rig.taillightMat) return;
  rig.taillightMat.emissive.set('#ff0a12');
  rig.taillightMat.emissiveIntensity = taillightIntensity(braking, night);
}
