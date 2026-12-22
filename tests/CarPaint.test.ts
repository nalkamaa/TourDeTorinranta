import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { getPaint } from '../src/game/Garage';
import { applyCarPaint } from '../src/game/GoldenHourScene';

describe('applyCarPaint', () => {
  it('gives special paints their own finish', () => {
    const mat = new THREE.MeshPhysicalMaterial();
    applyCarPaint(mat, getPaint('matte-black'));
    expect([mat.roughness, mat.clearcoat]).toEqual([0.75, 0]);
    applyCarPaint(mat, getPaint('gold'));
    expect([mat.metalness, mat.clearcoat]).toEqual([0.85, 1]);
    applyCarPaint(mat, getPaint('aurora'));
    expect(mat.iridescence).toBe(1);
    expect(`#${mat.color.getHexString()}`).toBe('#1fbf8f');
  });

  it('goes back to the showroom gloss for a factory colour', () => {
    const mat = new THREE.MeshPhysicalMaterial();
    applyCarPaint(mat, getPaint('aurora'));
    applyCarPaint(mat, getPaint('guards-red'));
    expect([mat.roughness, mat.metalness, mat.clearcoat, mat.iridescence]).toEqual([0.13, 0.26, 1, 0]);
  });
});
