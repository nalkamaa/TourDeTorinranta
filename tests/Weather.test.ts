import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PorschePhysics, WINTER_GRIP, brakeGripScale, tractionScale, CarInput } from '../src/game/PorschePhysics';
import { AIDriver, buildRacingLine, buildSpeedProfile } from '../src/game/RaceAI';
import { parseWeather, weatherGrip, weatherLabel } from '../src/game/Weather';
import {
  SNOWFALL_BOX,
  SnowKind,
  createSnowUniforms,
  patchMaterialForSnow,
  patchWorldForSnow,
  roadBermMask,
  roadRutMask,
  snowKindForMaterial,
  wrapFlake,
} from '../src/game/WinterScene';
import { IDLE, loadOuluTrack } from './helpers/raceSim';

const track = loadOuluTrack();

describe('Weather preset', () => {
  it('parses and labels weather, defaulting to dry', () => {
    expect(parseWeather('winter')).toBe('winter');
    expect(parseWeather('dry')).toBe('dry');
    expect(parseWeather(null)).toBe('dry');
    expect(parseWeather('lava')).toBe('dry');
    expect(weatherLabel('winter')).toBe('Winter');
  });

  it('winter is clearly more slippery than dry asphalt', () => {
    expect(weatherGrip('dry')).toBe(1);
    expect(weatherGrip('winter')).toBe(WINTER_GRIP);
    expect(WINTER_GRIP).toBeLessThan(0.8);
    expect(tractionScale(1)).toBe(1);
    expect(brakeGripScale(1)).toBe(1);
    expect(tractionScale(WINTER_GRIP)).toBeLessThan(1);
    // Braking suffers at least as much as cornering grip.
    expect(brakeGripScale(WINTER_GRIP)).toBeLessThanOrEqual(WINTER_GRIP);
  });
});

function newCar(mode: 'easy' | 'sport', grip: number): PorschePhysics {
  const p = new PorschePhysics(track);
  p.setHandlingMode(mode);
  p.surfaceGrip = grip;
  p.resetToStart();
  p.step(0, IDLE, false);
  return p;
}

describe('Winter physics', () => {
  it('scales the cornering envelope by the road grip', () => {
    const dry = newCar('sport', 1);
    const snow = newCar('sport', WINTER_GRIP);
    for (const v of [10, 25, 45]) {
      expect(snow.getPeakLateralAccel(v) / dry.getPeakLateralAccel(v)).toBeCloseTo(WINTER_GRIP, 5);
    }
    expect(snow.snowFactor).toBeCloseTo(1);
    expect(dry.snowFactor).toBe(0);
  });

  it('needs a much longer distance to stop from 100 km/h on snow', () => {
    const stopDistance = (grip: number) => {
      const p = newCar('sport', grip);
      const fwd = p.getForwardVector(new THREE.Vector3());
      p.velocity.copy(fwd.multiplyScalar(100 / 3.6));
      const start = p.position.clone();
      for (let i = 0; i < 600 && Math.hypot(p.velocity.x, p.velocity.z) > 0.5; i++) {
        p.step(1 / 60, { throttle: 0, brake: 1, steer: 0, handbrake: false }, true);
      }
      return p.position.distanceTo(start);
    };
    const dry = stopDistance(1);
    const snow = stopDistance(WINTER_GRIP);
    expect(snow).toBeGreaterThan(dry * 1.3);
  });

  it('accelerates more slowly on snow', () => {
    const speedAfter = (grip: number) => {
      const p = newCar('easy', grip);
      for (let i = 0; i < 180; i++) p.step(1 / 60, { throttle: 1, brake: 0, steer: 0, handbrake: false }, true);
      return Math.hypot(p.velocity.x, p.velocity.z);
    };
    expect(speedAfter(WINTER_GRIP)).toBeLessThan(speedAfter(1) * 0.92);
  });

  it('AI speed profile is slower on snow and rebuilds when the grip changes', () => {
    const dry = newCar('easy', 1);
    const snow = newCar('easy', WINTER_GRIP);
    const pd = buildSpeedProfile(track, dry);
    const ps = buildSpeedProfile(track, snow);
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    expect(mean(ps)).toBeLessThan(mean(pd) * 0.95);
    expect(Math.min(...ps)).toBeLessThan(Math.min(...pd));

    const driver = new AIDriver('t', track, dry, { skill: 1, laneBias: 0, aggression: 0.5, seed: 1 }, buildRacingLine(track));
    driver.computeInput(1 / 60, [], 0);
    const before = driver.debug.targetSpeedMs;
    dry.surfaceGrip = WINTER_GRIP;
    driver.computeInput(1 / 60, [], 0);
    expect(driver.debug.targetSpeedMs).toBeLessThanOrEqual(before);
  });

  it('an Easy kid flooring it on snow gets round a lap without hitting the walls (assists lift earlier)', () => {
    const p = newCar('easy', WINTER_GRIP);
    p.easyTopSpeedMs = 44.5;
    const d = new AIDriver('kid', track, p, { skill: 1.1, laneBias: 0, aggression: 0.7, seed: 7 }, buildRacingLine(track));
    d.reset();
    const floorIt = (i: CarInput): CarInput => ({ ...i, throttle: 1, brake: 0 });
    let maxSlip = 0;
    for (let t = 0; t < 75; t += 1 / 60) {
      p.step(1 / 60, floorIt(d.computeInput(1 / 60, [], t)), true);
      maxSlip = Math.max(maxSlip, Math.abs(p.slipAngleDeg));
    }
    expect(p.wallHits).toBe(0);
    // It does slide more than on dry asphalt, but ESC keeps it well short of a spin.
    expect(maxSlip).toBeLessThan(15);
  });
});

describe('Winter scenery', () => {
  it('maps world materials to snow behaviour and leaves glass and lights alone', () => {
    expect(snowKindForMaterial('Mat_Asphalt')).toBe(SnowKind.Road);
    expect(snowKindForMaterial('Mat_ParkGrass')).toBe(SnowKind.Ground);
    expect(snowKindForMaterial('Mat_Sidewalk')).toBe(SnowKind.Ground);
    expect(snowKindForMaterial('Mat_RoadLine')).toBe(SnowKind.Marking);
    expect(snowKindForMaterial('Mat_AutumnFoliageGold')).toBe(SnowKind.Foliage);
    expect(snowKindForMaterial('Mat_Bldg_Roof')).toBe(SnowKind.Generic);
    expect(snowKindForMaterial('Mat_LampGlow')).toBeNull();
    expect(snowKindForMaterial('Mat_WarmGlass')).toBeNull();
  });

  it('road snow: clear wheel ruts, packed snow between them, ploughed berms at the edges', () => {
    for (const rut of [0.31, 0.42, 0.58, 0.69]) expect(roadRutMask(rut)).toBe(0);
    expect(roadRutMask(0.5)).toBe(1);
    expect(roadRutMask(0.2)).toBe(1);
    expect(roadBermMask(0.5)).toBe(0);
    expect(roadBermMask(0.02)).toBeGreaterThan(0.9);
    expect(roadBermMask(0.98)).toBeGreaterThan(0.9);
  });

  it('patches each material once, with a per-kind program key and shared uniforms', () => {
    const u = createSnowUniforms();
    const road = new THREE.MeshStandardMaterial({ name: 'Mat_Asphalt' });
    expect(patchMaterialForSnow(road, u, SnowKind.Road)).toBe(true);
    expect(patchMaterialForSnow(road, u, SnowKind.Road)).toBe(false);
    expect(road.customProgramCacheKey()).toContain('|snow1');
    expect(patchMaterialForSnow(new THREE.MeshBasicMaterial(), u, SnowKind.Generic)).toBe(false);

    const root = new THREE.Group();
    root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ name: 'Mat_Bldg_Roof' })));
    root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ name: 'Mat_LampGlow' })));
    expect(patchWorldForSnow(root, u)).toBe(1);

    // The shader splice keeps the original chunks (so other patches like the headlights still apply).
    const shader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    };
    road.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(shader.uniforms.uSnow).toBe(u.uSnow);
    expect(shader.fragmentShader).toContain('#define SNOW_KIND 1');
    expect(shader.fragmentShader).toContain('#include <lights_fragment_end>');
    expect(shader.fragmentShader).toContain('snowCoverage(');
    expect(shader.vertexShader).toContain('vSnowUv = uv;');
  });

  it('snowflakes always wrap into the box around the camera', () => {
    const cam = new THREE.Vector3(-306, 4, 13);
    for (const p of [new THREE.Vector3(0, 0, 0), new THREE.Vector3(1e4, -500, -3e3), cam.clone()]) {
      const w = wrapFlake(p, cam);
      expect(Math.abs(w.x - cam.x)).toBeLessThanOrEqual(SNOWFALL_BOX.x / 2 + 1e-6);
      expect(Math.abs(w.y - cam.y)).toBeLessThanOrEqual(SNOWFALL_BOX.y / 2 + 1e-6);
      expect(Math.abs(w.z - cam.z)).toBeLessThanOrEqual(SNOWFALL_BOX.z / 2 + 1e-6);
    }
  });
});
