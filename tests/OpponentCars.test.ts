import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { FACTORY_PAINTS, PRIZES } from '../src/game/Garage';
import { CarRig, PORSCHE_PAINTS } from '../src/game/GoldenHourScene';
import { OPPONENT_PAINTS, OPPONENT_ROSTER, cloneCarRig, pickOpponentPaints, setTaillights } from '../src/game/OpponentCars';

function fakeRig(): CarRig {
  const root = new THREE.Group();
  const bodyGroup = new THREE.Group();
  bodyGroup.name = 'CarBodyGroup';
  root.add(bodyGroup);
  const paint = new THREE.MeshStandardMaterial({ name: 'Mat_CarPaint', color: '#c40c26' });
  const tail = new THREE.MeshStandardMaterial({ name: 'Mat_Taillight' });
  const glass = new THREE.MeshStandardMaterial({ name: 'Mat_Glass' });
  bodyGroup.add(new THREE.Mesh(new THREE.BoxGeometry(), [paint, glass]));
  bodyGroup.add(new THREE.Mesh(new THREE.BoxGeometry(), tail));
  bodyGroup.add(new THREE.SpotLight());
  const wheels: CarRig['wheels'] = { fl: null, fr: null, rl: null, rr: null };
  for (const [key, name] of [['fl', 'Wheel_FL'], ['fr', 'Wheel_FR'], ['rl', 'Wheel_RL'], ['rr', 'Wheel_RR']] as const) {
    const w = new THREE.Group();
    w.name = name;
    root.add(w);
    wheels[key] = w;
  }
  return { root, bodyGroup, wheels, paintMat: paint, taillightMat: tail };
}

describe('OpponentCars: colours', () => {
  it('every opponent gets a distinct colour different from the player paint', () => {
    const paints = [...FACTORY_PAINTS, ...PRIZES.filter((p) => p.kind === 'paint')];
    expect(paints).toHaveLength(12);
    for (const player of paints) {
      const picks = pickOpponentPaints(player.hex, OPPONENT_ROSTER.length);
      expect(picks).toHaveLength(OPPONENT_ROSTER.length);
      expect(picks.map((p) => p.hex)).not.toContain(player.hex);
      expect(new Set(picks.map((p) => p.hex)).size).toBe(picks.length);
      const own = new THREE.Color(player.hex);
      for (const p of picks) {
        const c = new THREE.Color(p.hex);
        expect(Math.hypot(c.r - own.r, c.g - own.g, c.b - own.b), `${player.name} vs ${p.name}`).toBeGreaterThan(0.3);
      }
    }
  });

  it('the garage offers exactly the factory colours for free', () => {
    expect(FACTORY_PAINTS.map(({ name, hex }) => ({ name, hex }))).toEqual(PORSCHE_PAINTS);
  });

  it('has enough factory colours for the full grid whatever the player picks', () => {
    expect(OPPONENT_PAINTS.length).toBeGreaterThanOrEqual(OPPONENT_ROSTER.length + 1);
  });
});

describe('OpponentCars: rig cloning', () => {
  it('clones the 911 with its own paint & tail-light materials, sharing the rest', () => {
    const src = fakeRig();
    const clone = cloneCarRig(src, '#1f5fd1');
    expect(clone.paintMat).not.toBe(src.paintMat);
    expect(clone.taillightMat).not.toBe(src.taillightMat);
    expect('#' + clone.paintMat!.color.getHexString()).toBe('#1f5fd1');
    expect('#' + src.paintMat!.color.getHexString()).toBe('#c40c26');
    expect(clone.bodyGroup.name).toBe('CarBodyGroup');
    expect(clone.bodyGroup).not.toBe(src.bodyGroup);
    expect(clone.wheels.fl?.name).toBe('Wheel_FL');
    expect(clone.wheels.rr).not.toBe(src.wheels.rr);
    let lights = 0;
    clone.root.traverse((o) => {
      if ((o as THREE.Light).isLight) lights++;
    });
    expect(lights).toBe(0);
    // Glass material is still shared (no needless material duplication)
    const srcGlass = ((src.bodyGroup.children[0] as THREE.Mesh).material as THREE.Material[])[1];
    const cloneGlass = ((clone.bodyGroup.children[0] as THREE.Mesh).material as THREE.Material[])[1];
    expect(cloneGlass).toBe(srcGlass);
  });

  it('brake lights glow per car', () => {
    const src = fakeRig();
    const a = cloneCarRig(src, '#f2c118');
    const b = cloneCarRig(src, '#3e8a3a');
    setTaillights(a, true);
    setTaillights(b, false);
    expect(a.taillightMat!.emissiveIntensity).toBeGreaterThan(b.taillightMat!.emissiveIntensity);
  });
});
