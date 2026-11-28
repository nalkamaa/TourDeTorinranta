import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { taillightIntensity } from '../src/game/CarLights';
import {
  LAMP_HEAD_LOCAL,
  createHeadlightUniforms,
  headlightBeam,
  lampHeadPosition,
  parseTimeOfDay,
  patchMaterialForHeadlights,
  poolLightWeight,
  selectNearest,
} from '../src/game/NightLighting';

describe('NightLighting: time of day setting', () => {
  it('only accepts "night", everything else falls back to golden hour', () => {
    expect(parseTimeOfDay('night')).toBe('night');
    expect(parseTimeOfDay('golden')).toBe('golden');
    expect(parseTimeOfDay(null)).toBe('golden');
    expect(parseTimeOfDay(undefined)).toBe('golden');
    expect(parseTimeOfDay('NIGHT')).toBe('golden');
  });
});

describe('NightLighting: street lamps', () => {
  it('lamp head matches the instanced Prop_Lamp transform (position, yaw, scale)', () => {
    const lamp = { pos: [12, 1.5, -40] as [number, number, number], yaw: 2.5777, scale: 1.1 };
    const dummy = new THREE.Object3D();
    dummy.position.set(...lamp.pos);
    dummy.rotation.set(0, lamp.yaw, 0);
    dummy.scale.setScalar(lamp.scale);
    dummy.updateMatrixWorld();
    const expected = new THREE.Vector3(LAMP_HEAD_LOCAL.forward, LAMP_HEAD_LOCAL.height, 0).applyMatrix4(dummy.matrixWorld);
    const got = lampHeadPosition(lamp);
    expect(got.distanceTo(expected)).toBeLessThan(1e-6);
  });

  it('selectNearest returns the k nearest lamps in ascending order', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 400 - 200;
    const n = 92;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < pos.length; i++) pos[i] = rnd();
    const focus = new THREE.Vector3(10, 3, -20);
    const k = 9;
    const idx = new Int32Array(k);
    const dist = new Float32Array(k);
    expect(selectNearest(pos, focus, k, idx, dist)).toBe(k);

    const brute = Array.from({ length: n }, (_, i) => ({
      i,
      d: Math.hypot(pos[i * 3] - focus.x, pos[i * 3 + 1] - focus.y, pos[i * 3 + 2] - focus.z),
    })).sort((a, b) => a.d - b.d);
    expect(Array.from(idx)).toEqual(brute.slice(0, k).map((b) => b.i));
    for (let j = 1; j < k; j++) expect(dist[j]).toBeGreaterThanOrEqual(dist[j - 1]);
  });

  it('selectNearest copes with fewer lamps than slots', () => {
    const idx = new Int32Array(5);
    const dist = new Float32Array(5);
    expect(selectNearest([0, 0, 0, 5, 0, 0], new THREE.Vector3(4, 0, 0), 5, idx, dist)).toBe(2);
    expect(idx[0]).toBe(1);
  });

  it('a pooled lamp light fades out before it is handed to the next lamp (no popping)', () => {
    expect(poolLightWeight(20, 20, 10)).toBe(0);
    expect(poolLightWeight(15, 20, 10)).toBeCloseTo(0.5);
    expect(poolLightWeight(5, 40, 10)).toBe(1);
    expect(poolLightWeight(5, Infinity, 10)).toBe(1);
  });
});

describe('NightLighting: headlight beam', () => {
  // Body frame: x right, y up, front of the car is -Z, headlights at z = -1.9, height 0.66.
  const ahead = (f: number, x = 0, y = 0) => ({ x, y, z: -1.9 - f });

  it('lights the road ahead and nothing behind the headlights', () => {
    expect(headlightBeam(ahead(10))).toBeGreaterThan(0.3);
    expect(headlightBeam({ x: 0, y: 0, z: 0 })).toBe(0);
    expect(headlightBeam({ x: 0, y: 0, z: 5 })).toBe(0);
  });

  it('fades with distance', () => {
    expect(headlightBeam(ahead(10))).toBeGreaterThan(headlightBeam(ahead(30)));
    expect(headlightBeam(ahead(30))).toBeGreaterThan(headlightBeam(ahead(60)));
    expect(headlightBeam(ahead(80))).toBe(0);
  });

  it('has a low-beam cut-off that does not dazzle oncoming drivers, with a kick-up on the kerb side', () => {
    // Eye height of a driver 25 m ahead on the left: dark
    expect(headlightBeam(ahead(25, -1.5, 1.2))).toBeLessThan(0.02);
    // Same height on the right (kerb side) is still lit by the kick-up
    expect(headlightBeam(ahead(25, 4, 1.2))).toBeGreaterThan(headlightBeam(ahead(25, -4, 1.2)) + 0.05);
  });

  it('is centred and spreads sideways', () => {
    expect(headlightBeam(ahead(15, 0))).toBeGreaterThan(headlightBeam(ahead(15, 5)));
    expect(headlightBeam(ahead(15, 5))).toBeGreaterThan(0.05);
  });

  it('patches standard materials once and splices into the three.js shader chunks', () => {
    const uniforms = createHeadlightUniforms();
    const std = new THREE.MeshStandardMaterial();
    const phys = new THREE.MeshPhysicalMaterial();
    const basic = new THREE.MeshBasicMaterial();
    expect(patchMaterialForHeadlights(std, uniforms)).toBe(true);
    expect(patchMaterialForHeadlights(std, uniforms)).toBe(false);
    expect(patchMaterialForHeadlights(phys, uniforms)).toBe(true);
    expect(patchMaterialForHeadlights(basic, uniforms)).toBe(false);

    const shader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    };
    std.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(shader.vertexShader).toContain('vHlWorld = (modelMatrix * hlWorld).xyz;');
    expect(shader.fragmentShader).toContain('headlightIrradiance(vHlWorld, hlN)');
    expect(shader.uniforms.uHlCount).toBe(uniforms.uHlCount);
    expect(std.customProgramCacheKey()).toContain('headlights');
  });
});

describe('Tail lights', () => {
  it('brake lights are always brighter than running lights, and both glow more at night', () => {
    for (const night of [false, true]) {
      expect(taillightIntensity(true, night)).toBeGreaterThan(taillightIntensity(false, night) * 2);
    }
    expect(taillightIntensity(false, true)).toBeGreaterThan(taillightIntensity(false, false));
    expect(taillightIntensity(true, true)).toBeGreaterThan(taillightIntensity(true, false));
  });
});
