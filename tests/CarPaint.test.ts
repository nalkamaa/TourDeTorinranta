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

describe('aurora colour shift', () => {
  const compile = (mat: THREE.MeshPhysicalMaterial) => {
    const shader = { uniforms: {} as Record<string, { value: number }>, vertexShader: '', fragmentShader: '#include <common>\n#include <normal_fragment_maps>' };
    mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, null as unknown as THREE.WebGLRenderer);
    return shader;
  };

  it('is on for the aurora paint only, without a new program per colour change', () => {
    const mat = new THREE.MeshPhysicalMaterial();
    applyCarPaint(mat, getPaint('guards-red'));
    const shader = compile(mat);
    expect(shader.uniforms.uAurora.value).toBe(0);
    applyCarPaint(mat, getPaint('aurora'));
    expect(shader.uniforms.uAurora.value).toBe(1);
    applyCarPaint(mat, getPaint('gold'));
    expect(shader.uniforms.uAurora.value).toBe(0);
  });

  it('has its own shader program key, so plain paint never shares it', () => {
    const mat = new THREE.MeshPhysicalMaterial();
    applyCarPaint(mat, getPaint('aurora'));
    expect(mat.customProgramCacheKey()).not.toBe(new THREE.MeshPhysicalMaterial().customProgramCacheKey());
  });
});
