import * as THREE from 'three';

/**
 * Winter preset for the Oulu circuit: snow cover spliced into every world material (packed snow
 * with wet wheel ruts on the road, deep snow on parks and ground, snow-capped roofs, barriers and
 * trees), plus a camera-following snowfall. The frozen estuary lives in GoldenHourScene's water
 * shader. Everything is driven by one shared uniform so switching weather never recompiles.
 */

/** How a material takes snow. */
export const SnowKind = {
  /** Upward faces only: roofs, barrier tops, monuments. */
  Generic: 0,
  /** Race asphalt: packed snow between darker wet wheel ruts, ploughed berms at the edges. */
  Road: 1,
  /** Terrain, parks, plazas, sidewalks: almost full cover. */
  Ground: 2,
  /** Tree canopies: snow sitting on the upper half of the foliage. */
  Foliage: 3,
  /** Paint on the road (lines, kerbs, chequers): patchy, mostly swept by tyres. */
  Marking: 4,
  /** Rails and other folds that catch drifting snow. */
  Ledge: 5,
} as const;
export type SnowKind = (typeof SnowKind)[keyof typeof SnowKind];

const NO_SNOW = new Set([
  'Mat_LampGlow',
  'Mat_GantryGlow',
  'Mat_GantryLightGreen',
  'Mat_WarmGlass',
  'Mat_Bldg_ModernGlass',
]);
const GROUND = new Set([
  'Mat_CityGround',
  'Mat_ParkGrass',
  'Mat_Pikisaari',
  'Mat_CobblePlaza',
  'Mat_WoodDeck',
  'Mat_Sidewalk',
]);
const MARKING = new Set([
  'Mat_RoadLine',
  'Mat_KerbRed',
  'Mat_KerbWhite',
  'Mat_Checkered',
  'Mat_CheckeredBlack',
  'Mat_BrakeSkid',
]);

/** Snow behaviour for a world material by its glTF name, or null to leave it untouched. */
export function snowKindForMaterial(name: string): SnowKind | null {
  if (NO_SNOW.has(name)) return null;
  if (name === 'Mat_Asphalt') return SnowKind.Road;
  if (GROUND.has(name)) return SnowKind.Ground;
  if (MARKING.has(name)) return SnowKind.Marking;
  if (name === 'Mat_AutumnFoliage' || name === 'Mat_AutumnFoliageGold') return SnowKind.Foliage;
  if (name === 'Mat_BarrierRail') return SnowKind.Ledge;
  return SnowKind.Generic;
}

/**
 * CPU mirror of the road wheel-rut pattern: 1 where the snow between the ruts is untouched,
 * 0 in a rut. `u` is the asphalt UV across the road (0 = left edge, 1 = right edge).
 */
export function roadRutMask(u: number): number {
  const ruts = [0.31, 0.42, 0.58, 0.69];
  const d = Math.min(...ruts.map((r) => Math.abs(u - r)));
  return THREE.MathUtils.smoothstep(d, 0.035, 0.07);
}

/** Ploughed snow berm weight near the barriers (0 mid-road .. 1 at the edge). */
export function roadBermMask(u: number): number {
  return Math.max(THREE.MathUtils.smoothstep(0.16 - u, 0, 0.13), THREE.MathUtils.smoothstep(u - 0.84, 0, 0.13));
}

export interface SnowUniforms {
  uSnow: { value: number };
  uSnowNight: { value: number };
}

export function createSnowUniforms(): SnowUniforms {
  return { uSnow: { value: 0 }, uSnowNight: { value: 0 } };
}

const SNOW_COMMON_GLSL = /* glsl */ `
uniform float uSnow;
uniform float uSnowNight;
varying vec3 vSnowWPos;
varying vec3 vSnowWN;
varying vec2 vSnowUv;

float snowHash(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.53);
  return fract(p.x * p.y);
}
float snowNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = snowHash(i);
  float b = snowHash(i + vec2(1.0, 0.0));
  float c = snowHash(i + vec2(0.0, 1.0));
  float d = snowHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float snowFbm(vec2 p) {
  float v = snowNoise(p) * 0.55;
  v += snowNoise(p * 2.13 + 17.1) * 0.30;
  v += snowNoise(p * 4.37 - 9.7) * 0.15;
  return v;
}

float snowCoverage(vec3 wp, vec3 wn, vec2 uv0) {
  float up = wn.y;
  float n = snowFbm(wp.xz * 0.35);
  float nFine = snowNoise(wp.xz * 2.7);
#if SNOW_KIND == 1
  // uv.x runs across the road, uv.y along it (~10 m per unit).
  float along = uv0.y * 10.0;
  float u = uv0.x + (snowNoise(vec2(along * 0.035, 3.1)) - 0.5) * 0.05;
  // Crumbled rut edges and scattered lumps.
  u += (snowNoise(vec2(along * 1.7, uv0.x * 46.0)) - 0.5) * 0.022 + (snowNoise(vec2(along * 6.0, uv0.x * 150.0)) - 0.5) * 0.010;
  float edge = max(smoothstep(0.16, 0.03, u), smoothstep(0.84, 0.97, u));
  float d = min(min(abs(u - 0.31), abs(u - 0.42)), min(abs(u - 0.58), abs(u - 0.69)));
  float rut = smoothstep(0.040, 0.062, d);
  // Thin streaks of snow dragged into the ruts.
  rut = max(rut, 0.34 * smoothstep(0.50, 0.95, snowNoise(vec2(along * 0.45, uv0.x * 74.0))));
  float packedSnow = 0.50 + 0.38 * n;
  float cov = mix(rut * packedSnow, 1.0, edge);
  cov *= smoothstep(0.18, 0.46, n + nFine * 0.28 + 0.22);
  return clamp(cov, 0.0, 1.0) * smoothstep(0.6, 0.9, up);
#elif SNOW_KIND == 2
  return smoothstep(0.35, 0.75, up) * clamp(0.80 + n * 0.32 - (1.0 - nFine) * 0.07, 0.0, 1.0);
#elif SNOW_KIND == 3
  return smoothstep(-0.15, 0.55, up) * smoothstep(0.28, 0.62, n * 0.55 + nFine * 0.6);
#elif SNOW_KIND == 4
  return smoothstep(0.6, 0.9, up) * smoothstep(0.42, 0.72, n + nFine * 0.25) * 0.85;
#elif SNOW_KIND == 5
  // Blown snow packs into the fold of the rail, thinner in places.
  up = max(up, normalize(cross(dFdx(wp), dFdy(wp))).y);
  return smoothstep(0.32, 0.5, up) * smoothstep(0.22, 0.42, n + nFine * 0.18);
#else
  // Rounded-off normals hide flat tops such as the barrier rail, so look at the real face as well.
  up = max(up, normalize(cross(dFdx(wp), dFdy(wp))).y);
  return smoothstep(0.55, 0.85, up) * clamp(0.72 + n * 0.38, 0.0, 1.0);
#endif
}
`;

/** Splice winter snow into a standard material. Returns false if not applicable / already done. */
export function patchMaterialForSnow(mat: THREE.Material, uniforms: SnowUniforms, kind: SnowKind): boolean {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.userData.snowPatched) return false;
  std.userData.snowPatched = true;
  std.userData.snowKind = kind;
  const prevCompile = std.onBeforeCompile;
  std.onBeforeCompile = (shader, renderer) => {
    prevCompile?.call(std, shader, renderer);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSnowWPos;\nvarying vec3 vSnowWN;\nvarying vec2 vSnowUv;')
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        vec4 snowWP = vec4(transformed, 1.0);
        vec3 snowN = objectNormal;
        #ifdef USE_INSTANCING
          snowWP = instanceMatrix * snowWP;
          snowN = mat3(instanceMatrix) * snowN;
        #endif
        vSnowWPos = (modelMatrix * snowWP).xyz;
        vSnowWN = normalize(mat3(modelMatrix) * snowN);
        vSnowUv = uv;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n#define SNOW_KIND ${kind}\n${SNOW_COMMON_GLSL}`)
      .replace(
        // After the per-instance colour, or snow on a red car would be red.
        '#include <color_fragment>',
        `#include <color_fragment>
        float snowCov = 0.0;
        if (uSnow > 0.001) {
          snowCov = snowCoverage(vSnowWPos, normalize(vSnowWN), vSnowUv) * uSnow;
          #if SNOW_KIND == 1
            diffuseColor.rgb *= mix(1.0, 0.58, uSnow); // wet, dark meltwater asphalt in the ruts
          #elif SNOW_KIND == 3
            float leafLum = dot(diffuseColor.rgb, vec3(0.3, 0.55, 0.15));
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(leafLum) * vec3(0.62, 0.58, 0.50), 0.55 * uSnow);
          #endif
          vec3 snowAlbedo = vec3(0.84, 0.875, 0.93) * (0.93 + 0.07 * snowNoise(vSnowWPos.xz * 6.0));
          #if SNOW_KIND == 1 || SNOW_KIND == 4
            snowAlbedo *= vec3(0.84, 0.845, 0.87); // compacted, a little grey from traffic
          #endif
          diffuseColor.rgb = mix(diffuseColor.rgb, snowAlbedo, snowCov);
        }`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        if (uSnow > 0.001) {
          #if SNOW_KIND == 1 || SNOW_KIND == 4
            // Wet sheen under the snow; kept matte at night so lamps and headlights do not mirror on the road.
            float wetGloss = uSnowNight > 0.5 ? 0.75 : 0.4;
            roughnessFactor = mix(roughnessFactor, max(0.2, roughnessFactor * wetGloss), uSnow);
          #endif
          roughnessFactor = mix(roughnessFactor, 0.8, snowCov);
        }`
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        metalnessFactor *= 1.0 - snowCov;`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        #ifndef FLAT_SHADED
          if (snowCov > 0.0) normal = normalize(mix(normal, normalize(vNormal) * faceDirection, snowCov * 0.85));
        #endif`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (snowCov > 0.25) {
          // Sparse view-dependent ice-crystal glints close to the camera.
          vec3 toCamS = cameraPosition - vSnowWPos;
          float camDist = length(toCamS);
          vec3 Vs = toCamS / max(camDist, 0.001);
          vec2 crystal = vSnowWPos.xz * 34.0;
          vec2 gc = floor(crystal);
          float g1 = fract(sin(dot(gc, vec2(12.9898, 78.233)) + dot(floor(Vs.xz * 9.0), vec2(3.7, 9.1))) * 43758.5453);
          vec2 jit = vec2(fract(g1 * 917.3), fract(g1 * 531.7)) * 0.5 + 0.25;
          float glint = g1;
          float dotShape = smoothstep(0.24, 0.05, length(fract(crystal) - jit));
          float spark = step(0.996, glint) * dotShape * snowCov * (1.0 - smoothstep(4.0, 13.0, camDist));
          totalEmissiveRadiance += vec3(0.85, 0.92, 1.0) * spark * (uSnowNight > 0.5 ? 0.35 : 0.9);
        }`
      );
  };
  const prevKey = std.customProgramCacheKey.bind(std);
  std.customProgramCacheKey = () => `${prevKey()}|snow${kind}`;
  std.needsUpdate = true;
  return true;
}

/** Patch every world material under `root` by name. Returns the number of materials patched. */
export function patchWorldForSnow(root: THREE.Object3D, uniforms: SnowUniforms): number {
  let patched = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const kind = snowKindForMaterial(m.name);
      if (kind !== null && patchMaterialForSnow(m, uniforms, kind)) patched++;
    }
  });
  return patched;
}

// --- Falling snow ---------------------------------------------------------------------------

/** Size of the camera-following box the flakes wrap around in (m). */
export const SNOWFALL_BOX = new THREE.Vector3(64, 34, 64);

/** Wrap a flake's drifting position into the box centred on the camera (CPU mirror of the shader). */
export function wrapFlake(p: THREE.Vector3, cam: THREE.Vector3, box = SNOWFALL_BOX, out = new THREE.Vector3()): THREE.Vector3 {
  const wrap = (v: number, c: number, size: number) => c + (((v - c + size * 0.5) % size) + size) % size - size * 0.5;
  return out.set(wrap(p.x, cam.x, box.x), wrap(p.y, cam.y, box.y), wrap(p.z, cam.z, box.z));
}

export class Snowfall {
  readonly points: THREE.Points;
  private readonly uniforms: {
    uTime: { value: number };
    uCam: { value: THREE.Vector3 };
    uBox: { value: THREE.Vector3 };
    uScale: { value: number };
    uColor: { value: THREE.Color };
    uWind: { value: THREE.Vector2 };
  };

  constructor(count = 9000, seed = 1) {
    const pos = new Float32Array(count * 3);
    const speed = new Float32Array(count);
    const phase = new Float32Array(count);
    const size = new Float32Array(count);
    let s = seed * 9301 + 49297;
    const rnd = () => {
      s = (s * 9301 + 49297) % 233280;
      return s / 233280;
    };
    for (let i = 0; i < count; i++) {
      pos[i * 3] = rnd() * SNOWFALL_BOX.x;
      pos[i * 3 + 1] = rnd() * SNOWFALL_BOX.y;
      pos[i * 3 + 2] = rnd() * SNOWFALL_BOX.z;
      speed[i] = 0.9 + rnd() * 0.9;
      phase[i] = rnd() * Math.PI * 2;
      size[i] = 0.03 + rnd() * 0.04;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aSpeed', new THREE.BufferAttribute(speed, 1));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    // The shader moves every flake next to the camera, so the CPU bounds never matter.
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);

    this.uniforms = {
      uTime: { value: 0 },
      uCam: { value: new THREE.Vector3() },
      uBox: { value: SNOWFALL_BOX.clone() },
      uScale: { value: 600 },
      uColor: { value: new THREE.Color(1, 1, 1) },
      uWind: { value: new THREE.Vector2(0.55, 0.25) },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      transparent: true,
      depthWrite: false,
      fog: false,
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uCam;
        uniform vec3 uBox;
        uniform float uScale;
        uniform vec2 uWind;
        attribute float aSpeed;
        attribute float aPhase;
        attribute float aSize;
        varying float vAlpha;
        void main() {
          vec3 p = position;
          p.y -= uTime * aSpeed;
          p.x += sin(uTime * 0.7 + aPhase) * 0.55 + uWind.x * uTime;
          p.z += cos(uTime * 0.53 + aPhase * 1.3) * 0.55 + uWind.y * uTime;
          vec3 rel = mod(p - uCam + uBox * 0.5, uBox) - uBox * 0.5;
          vec3 world = uCam + rel;
          vec4 mv = viewMatrix * vec4(world, 1.0);
          float dist = -mv.z;
          gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(aSize * uScale / max(dist, 0.1), 1.0, 8.0);
          vec3 edge = abs(rel) / (uBox * 0.5);
          float boxFade = 1.0 - smoothstep(0.75, 1.0, max(edge.x, max(edge.y, edge.z)));
          vAlpha = boxFade * smoothstep(0.4, 1.6, dist) * (1.0 - smoothstep(18.0, 32.0, dist));
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          vec2 c = gl_PointCoord - 0.5;
          float r = dot(c, c) * 4.0;
          float a = exp(-r * 2.6) * (1.0 - r) * vAlpha;
          if (a < 0.01) discard;
          gl_FragColor = vec4(uColor, a);
        }
      `,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 5;
    this.points.visible = false;
    this.points.name = 'WinterSnowfall';
  }

  setVisible(on: boolean): void {
    this.points.visible = on;
  }

  /** Flake tint: lit by the current key + sky light so they never glow brighter than the snow cover. */
  setColor(color: THREE.Color): void {
    this.uniforms.uColor.value.copy(color);
  }

  update(timeSec: number, camera: THREE.PerspectiveCamera, renderHeightPx: number): void {
    if (!this.points.visible) return;
    this.uniforms.uTime.value = timeSec;
    this.uniforms.uCam.value.copy(camera.position);
    this.uniforms.uScale.value = renderHeightPx / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5));
  }
}
