import * as THREE from 'three';
import type { CarRig } from './GoldenHourScene';
import type { PropInstanceMeta } from './TrackSpline';

/**
 * Night-mode lighting for the Oulu street circuit.
 *
 * Budget-conscious design (a six-car race already costs ~400 draw calls):
 *  - Street lamps: only the `lampLightCount` lamps nearest the camera get a real (unshadowed) SpotLight.
 *    The pool has a fixed size so three.js never recompiles shaders mid-race, and the farthest pooled
 *    light fades out before it is handed to another lamp, so nothing pops.
 *  - Every other lamp paints an additive light-pool decal on the road (one instanced draw call),
 *    cross-faded against its real light.
 *  - Headlights: no SpotLights. A shared analytic low-beam term (cut-off, kerb-side kick-up, distance
 *    fall-off) is spliced into every MeshStandardMaterial and evaluated for up to six cars. It costs a few
 *    ALU ops per pixel, adds no shadow passes or draw calls, and lights the road properly at grazing angles.
 *  - Lamp heads, headlights and tail lights glow through one additive Points draw call plus bloom.
 *  - Red tail-light spill on the asphalt is a second instanced decal draw call.
 */

export type TimeOfDay = 'golden' | 'night';

export const TIME_OF_DAY_STORAGE_KEY = 'oulu_time_of_day';

export function parseTimeOfDay(value: string | null | undefined): TimeOfDay {
  return value === 'night' ? 'night' : 'golden';
}

/** Lamp luminaire (lens) offset in the Prop_Lamp model's local frame (Blender x 1.56, z 6.07). */
export const LAMP_HEAD_LOCAL = { forward: 1.56, height: 6.07 } as const;

/** World position of a street lamp's luminaire, following the instancing transform used in GoldenHourScene. */
export function lampHeadPosition(lamp: PropInstanceMeta, out = new THREE.Vector3()): THREE.Vector3 {
  const s = lamp.scale;
  return out.set(
    lamp.pos[0] + Math.cos(lamp.yaw) * LAMP_HEAD_LOCAL.forward * s,
    lamp.pos[1] + LAMP_HEAD_LOCAL.height * s,
    lamp.pos[2] - Math.sin(lamp.yaw) * LAMP_HEAD_LOCAL.forward * s
  );
}

/**
 * Indices of the `k` positions nearest to `focus` (xyz triplets), nearest first.
 * Writes into `outIdx` / `outDist` and returns how many were found.
 */
export function selectNearest(
  positions: ArrayLike<number>,
  focus: THREE.Vector3,
  k: number,
  outIdx: Int32Array,
  outDist: Float32Array
): number {
  const n = Math.floor(positions.length / 3);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const dx = positions[i * 3] - focus.x;
    const dy = positions[i * 3 + 1] - focus.y;
    const dz = positions[i * 3 + 2] - focus.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (count === k && d >= outDist[k - 1]) continue;
    let j = count < k ? count++ : k - 1;
    while (j > 0 && outDist[j - 1] > d) {
      outDist[j] = outDist[j - 1];
      outIdx[j] = outIdx[j - 1];
      j--;
    }
    outDist[j] = d;
    outIdx[j] = i;
  }
  return count;
}

/**
 * Weight of each pooled real light given sorted distances. `dist` holds `lights + 1` entries where
 * the last one is the nearest lamp that did NOT get a light. A pooled light fades to zero as its lamp
 * becomes as far away as that next lamp, so swapping which lamp owns the light is seamless.
 */
export function poolLightWeight(dist: number, nextUnlitDist: number, blendMeters: number): number {
  if (!Number.isFinite(nextUnlitDist)) return 1;
  return THREE.MathUtils.clamp((nextUnlitDist - dist) / blendMeters, 0, 1);
}

/** Car lamp positions in the 911 GT3 body frame (front is -Z), measured from porsche_911.glb. */
const HEADLIGHT_LOCAL = [new THREE.Vector3(-0.665, 0.735, -1.8), new THREE.Vector3(0.665, 0.735, -1.8)];
const TAILLIGHT_LOCAL = [new THREE.Vector3(-0.72, 0.78, 2.22), new THREE.Vector3(0.72, 0.78, 2.22)];
const HEADLIGHT_SOURCE_LOCAL = new THREE.Vector3(0, 0.66, -1.9);

/** Most cars whose headlights light the world (player + 5 opponents). */
export const MAX_HEADLIGHT_CARS = 6;

/**
 * CPU mirror of the GLSL low-beam pattern (see HEADLIGHT_GLSL) for a point in the car's body frame.
 * Returns the relative irradiance factor before surface orientation: 0 behind the car or above the cut-off.
 */
export function headlightBeam(local: { x: number; y: number; z: number }): number {
  const f = -local.z - 1.9;
  if (f <= 0.2 || f >= 75) return 0;
  const h = local.x / (f + 1.4);
  const lateral = Math.exp(-h * h * 7.0) + 0.3 * Math.exp(-h * h * 1.6);
  const v = (local.y - 0.66) / f;
  // European low beam: flat cut-off on the left, 15 deg kick-up toward the kerb on the right.
  const kick = Math.max(0, local.x) / f * 0.27;
  const cutoff = 1 - THREE.MathUtils.smoothstep(v - kick, -0.012, 0.006);
  const near = THREE.MathUtils.smoothstep(f, 0.2, 3.0);
  const fall = 1 / (1 + (f * f) / (28 * 28));
  return lateral * cutoff * near * fall;
}

/**
 * GLSL injected into every lit MeshStandardMaterial: an analytic headlight term per car.
 * Real SpotLights light a flat road only at grazing incidence (N.L ~ 0.03) so the beam on asphalt is
 * almost invisible unless the car ahead is blown out; this term keeps a physically-shaped low beam with
 * a softened Lambert so the road, lines and kerbs read clearly, while costing only a few ALU ops.
 */
const HEADLIGHT_GLSL = `
  uniform int uHlCount;
  uniform mat4 uHlInv[${MAX_HEADLIGHT_CARS}];
  uniform vec3 uHlPos[${MAX_HEADLIGHT_CARS}];
  uniform float uHlIntensity[${MAX_HEADLIGHT_CARS}];
  uniform vec3 uHlColor;
  uniform sampler2D uLampMap;
  uniform vec4 uLampArea;
  uniform vec3 uLampColor;
  varying vec3 vHlWorld;

  // Glow of the street lamps on whatever stands beside them: walls, crowns, parked cars, people.
  vec3 lampIrradiance(vec3 wp, vec3 nW) {
    vec3 lamp = texture2D(uLampMap, (wp.xz - uLampArea.xy) * uLampArea.zw).rgb;
    float toLamp = 6.0 - wp.y;
    vec3 dir = normalize(vec3(lamp.g, max(lamp.r, 1e-4) * clamp(toLamp * 0.16, -0.6, 0.9), lamp.b) + vec3(0.0, 1e-4, 0.0));
    float wrap = clamp(dot(nW, dir) * 0.7 + 0.3, 0.0, 1.0);
    float reach = 1.0 / (1.0 + max(wp.y - 5.0, 0.0) * max(wp.y - 5.0, 0.0) * 0.10);
    // Flat ground already gets its light from the lamps themselves.
    float ground = smoothstep(0.75, 0.95, nW.y) * smoothstep(0.9, 0.4, wp.y);
    return uLampColor * lamp.r * wrap * reach * (1.0 - ground);
  }

  vec3 headlightIrradiance(vec3 wp, vec3 nW) {
    vec3 irr = vec3(0.0);
    for (int i = 0; i < ${MAX_HEADLIGHT_CARS}; i++) {
      if (i >= uHlCount) break;
      vec3 lp = (uHlInv[i] * vec4(wp, 1.0)).xyz;
      float f = -lp.z - 1.9;
      if (f <= 0.2 || f >= 75.0) continue;
      float h = lp.x / (f + 1.4);
      float lateral = exp(-h * h * 7.0) + 0.3 * exp(-h * h * 1.6);
      float v = (lp.y - 0.66) / f;
      float kick = max(lp.x, 0.0) / f * 0.27;
      float cutoff = 1.0 - smoothstep(-0.012, 0.006, v - kick);
      float nearFade = smoothstep(0.2, 3.0, f);
      float fall = 1.0 / (1.0 + f * f / 784.0);
      vec3 L = normalize(uHlPos[i] - wp);
      float ndl = dot(nW, L);
      float shade = ndl > -0.02 ? mix(0.55, 1.0, clamp(ndl, 0.0, 1.0)) : 0.0;
      irr += uHlIntensity[i] * lateral * cutoff * nearFade * fall * shade;
    }
    return irr * uHlColor;
  }
`;

export interface HeadlightUniforms {
  uHlCount: { value: number };
  uHlInv: { value: THREE.Matrix4[] };
  uHlPos: { value: THREE.Vector3[] };
  uHlIntensity: { value: number[] };
  uHlColor: { value: THREE.Color };
  /** Lamp light seen from above: r = strength, gb = direction (x, z) times strength. */
  uLampMap: { value: THREE.Texture };
  uLampArea: { value: THREE.Vector4 };
  uLampColor: { value: THREE.Color };
}

const LAMP_MAP_SIZE = 512;

/** Bakes every street lamp into one small map of the city, so that far lamps light their surroundings too. */
function bakeLampMap(heads: Float32Array, count: number): { map: THREE.DataTexture; area: THREE.Vector4 } {
  const margin = 30;
  const reach = 26;
  const box = new THREE.Box2().makeEmpty();
  for (let i = 0; i < count; i++) box.expandByPoint(new THREE.Vector2(heads[i * 3], heads[i * 3 + 2]));
  if (box.isEmpty()) box.set(new THREE.Vector2(0, 0), new THREE.Vector2(1, 1));
  box.expandByScalar(margin);
  const size = box.getSize(new THREE.Vector2());
  const n = LAMP_MAP_SIZE;
  const acc = new Float32Array(n * n * 3);
  for (let i = 0; i < count; i++) {
    const cx = ((heads[i * 3] - box.min.x) / size.x) * n;
    const cz = ((heads[i * 3 + 2] - box.min.y) / size.y) * n;
    const rx = (reach / size.x) * n;
    const rz = (reach / size.y) * n;
    for (let z = Math.max(0, Math.floor(cz - rz)); z < Math.min(n, cz + rz); z++) {
      for (let x = Math.max(0, Math.floor(cx - rx)); x < Math.min(n, cx + rx); x++) {
        const dx = ((cx - x - 0.5) / n) * size.x;
        const dz = ((cz - z - 0.5) / n) * size.y;
        const d2 = dx * dx + dz * dz;
        const edge = Math.max(0, 1 - d2 / (reach * reach));
        const e = (18 / (d2 + 18)) * edge * edge;
        const k = (z * n + x) * 3;
        const inv = 1 / Math.sqrt(d2 + 6);
        acc[k] += e;
        acc[k + 1] += dx * inv * e;
        acc[k + 2] += dz * inv * e;
      }
    }
  }
  const data = new Uint16Array(n * n * 4);
  for (let i = 0; i < n * n; i++) {
    for (let c = 0; c < 3; c++) data[i * 4 + c] = THREE.DataUtils.toHalfFloat(acc[i * 3 + c]);
    data[i * 4 + 3] = THREE.DataUtils.toHalfFloat(1);
  }
  const map = new THREE.DataTexture(data, n, n, THREE.RGBAFormat, THREE.HalfFloatType);
  map.minFilter = map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  return { map, area: new THREE.Vector4(box.min.x, box.min.y, 1 / size.x, 1 / size.y) };
}

export function createHeadlightUniforms(): HeadlightUniforms {
  return {
    uHlCount: { value: 0 },
    uHlInv: { value: Array.from({ length: MAX_HEADLIGHT_CARS }, () => new THREE.Matrix4()) },
    uHlPos: { value: Array.from({ length: MAX_HEADLIGHT_CARS }, () => new THREE.Vector3()) },
    uHlIntensity: { value: new Array(MAX_HEADLIGHT_CARS).fill(0) },
    uHlColor: { value: new THREE.Color('#eef3ff') },
    uLampMap: { value: new THREE.Texture() },
    uLampArea: { value: new THREE.Vector4(0, 0, 1, 1) },
    uLampColor: { value: new THREE.Color(0, 0, 0) },
  };
}

/** Add the analytic headlight term to a standard/physical material. Returns false if not applicable. */
export function patchMaterialForHeadlights(mat: THREE.Material, uniforms: HeadlightUniforms): boolean {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.userData.hlPatched) return false;
  std.userData.hlPatched = true;
  const prevCompile = std.onBeforeCompile;
  std.onBeforeCompile = (shader, renderer) => {
    prevCompile?.call(std, shader, renderer);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vHlWorld;')
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
        vec4 hlWorld = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          hlWorld = instanceMatrix * hlWorld;
        #endif
        vHlWorld = (modelMatrix * hlWorld).xyz;`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${HEADLIGHT_GLSL}`)
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        if (uHlCount > 0) {
          vec3 hlN = inverseTransformDirection(normal, viewMatrix);
          reflectedLight.directDiffuse += (headlightIrradiance(vHlWorld, hlN) + lampIrradiance(vHlWorld, hlN)) * BRDF_Lambert(material.diffuseColor);
        }`
      );
  };
  const prevKey = std.customProgramCacheKey.bind(std);
  std.customProgramCacheKey = () => `${prevKey()}|headlights`;
  std.needsUpdate = true;
  return true;
}

export interface NightCarState {
  rig: CarRig;
  active: boolean;
  braking: boolean;
}

const LAMP_COLOR = new THREE.Color('#ffc27a');
const HEAD_COLOR = new THREE.Color('#eef3ff');

function makeRadialTexture(stops: Array<[number, string]>, size = 128): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [t, c] of stops) grad.addColorStop(t, c);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

/** Additive ground decal material for light pools (per-instance colour * intensity). */
function makeDecalMaterial(map: THREE.Texture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uMap: { value: map } },
    vertexShader: `
      attribute vec3 aColor;
      varying vec2 vUv;
      varying vec3 vColor;
      void main() {
        vUv = uv;
        vColor = aColor;
        gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D uMap;
      varying vec2 vUv;
      varying vec3 vColor;
      void main() {
        float a = texture2D(uMap, vUv).r;
        gl_FragColor = vec4(vColor * a, 1.0);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4,
    toneMapped: false,
  });
}

export class NightLights {
  readonly group = new THREE.Group();

  private readonly lampHeads: Float32Array;
  private readonly lampCount: number;
  private readonly lampLights: THREE.SpotLight[] = [];
  private readonly nearestIdx: Int32Array;
  private readonly nearestDist: Float32Array;

  private readonly lampPools: THREE.InstancedMesh;
  private readonly lampPoolColor: THREE.InstancedBufferAttribute;
  private readonly lampPoolFade: Float32Array;

  readonly headlightUniforms: HeadlightUniforms;
  private readonly tailPools: THREE.InstancedMesh;
  private readonly tailPoolColor: THREE.InstancedBufferAttribute;
  private readonly maxCars: number;
  private readonly brakeGlow: Float32Array;

  private readonly flares: THREE.Points;
  private readonly flarePos: THREE.BufferAttribute;
  private readonly flareDir: THREE.BufferAttribute;
  private readonly flareColor: THREE.BufferAttribute;
  private readonly flareUniforms: { uScale: { value: number } };

  private enabled = false;

  private readonly tmpV = new THREE.Vector3();
  private readonly tmpV2 = new THREE.Vector3();
  private readonly tmpFocus = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();

  constructor(
    scene: THREE.Scene,
    lamps: PropInstanceMeta[],
    opts: { maxCars?: number; lampLightCount?: number } = {}
  ) {
    this.group.name = 'NightLights';
    this.group.visible = false;
    scene.add(this.group);

    this.maxCars = opts.maxCars ?? 6;
    const lampLightCount = Math.min(opts.lampLightCount ?? 8, lamps.length);
    this.lampCount = lamps.length;
    this.lampHeads = new Float32Array(lamps.length * 3);
    lamps.forEach((lamp, i) => {
      lampHeadPosition(lamp, this.tmpV).toArray(this.lampHeads, i * 3);
    });
    this.nearestIdx = new Int32Array(lampLightCount + 1);
    this.nearestDist = new Float32Array(lampLightCount + 1);

    // --- Pooled street-lamp spotlights (warm high-pressure-sodium/LED mix, aimed straight down) ---
    for (let i = 0; i < lampLightCount; i++) {
      const light = new THREE.SpotLight(LAMP_COLOR, 0, 30, THREE.MathUtils.degToRad(68), 0.75, 1.6);
      light.castShadow = false;
      this.group.add(light);
      this.group.add(light.target);
      this.lampLights.push(light);
    }

    // --- Ground light-pool decals for every lamp (one draw call) ---
    const poolTex = makeRadialTexture([
      [0, 'rgba(255,255,255,1)'],
      [0.35, 'rgba(160,160,160,1)'],
      [0.7, 'rgba(40,40,40,1)'],
      [1, 'rgba(0,0,0,1)'],
    ]);
    const poolGeo = new THREE.PlaneGeometry(1, 1);
    poolGeo.rotateX(-Math.PI / 2);
    this.lampPoolColor = new THREE.InstancedBufferAttribute(new Float32Array(lamps.length * 3), 3);
    poolGeo.setAttribute('aColor', this.lampPoolColor);
    this.lampPools = new THREE.InstancedMesh(poolGeo, makeDecalMaterial(poolTex), Math.max(1, lamps.length));
    this.lampPools.count = lamps.length;
    this.lampPools.frustumCulled = false;
    this.lampPools.renderOrder = 2;
    this.lampPoolFade = new Float32Array(lamps.length).fill(1);
    lamps.forEach((lamp, i) => {
      const hx = this.lampHeads[i * 3];
      const hz = this.lampHeads[i * 3 + 2];
      // Lamp base sits ~0.15 m above the road surface (sidewalk kerb); paint the pool just above asphalt.
      this.tmpMat.compose(
        this.tmpV.set(hx, lamp.pos[1] - 0.1, hz),
        this.tmpQuat.setFromAxisAngle(new THREE.Vector3(0, 1, 0), lamp.yaw),
        this.tmpScale.set(15, 1, 13)
      );
      this.lampPools.setMatrixAt(i, this.tmpMat);
    });
    this.lampPools.instanceMatrix.needsUpdate = true;
    this.group.add(this.lampPools);

    // --- Car headlights: analytic low-beam term patched into every lit material (see patchScene) ---
    this.headlightUniforms = createHeadlightUniforms();
    const lampMap = bakeLampMap(this.lampHeads, lamps.length);
    this.headlightUniforms.uLampMap.value = lampMap.map;
    this.headlightUniforms.uLampArea.value.copy(lampMap.area);
    this.headlightUniforms.uLampColor.value.copy(LAMP_COLOR).multiplyScalar(11);

    // --- Red tail-light spill decals behind every car (one draw call) ---
    const tailTex = makeRadialTexture([
      [0, 'rgba(255,255,255,1)'],
      [0.45, 'rgba(90,90,90,1)'],
      [1, 'rgba(0,0,0,1)'],
    ]);
    const tailGeo = new THREE.PlaneGeometry(1, 1);
    tailGeo.rotateX(-Math.PI / 2);
    this.tailPoolColor = new THREE.InstancedBufferAttribute(new Float32Array(this.maxCars * 3), 3);
    tailGeo.setAttribute('aColor', this.tailPoolColor);
    this.tailPools = new THREE.InstancedMesh(tailGeo, makeDecalMaterial(tailTex), this.maxCars);
    this.tailPools.frustumCulled = false;
    this.tailPools.renderOrder = 2;
    this.group.add(this.tailPools);
    this.brakeGlow = new Float32Array(this.maxCars);

    // --- Glow flares: lamp heads + 2 headlights + 2 tail lights per car, one Points draw call ---
    const flareCount = lamps.length + this.maxCars * 4;
    const flareGeo = new THREE.BufferGeometry();
    this.flarePos = new THREE.BufferAttribute(new Float32Array(flareCount * 3), 3);
    this.flareDir = new THREE.BufferAttribute(new Float32Array(flareCount * 3), 3);
    this.flareColor = new THREE.BufferAttribute(new Float32Array(flareCount * 3), 3);
    const flareSize = new THREE.BufferAttribute(new Float32Array(flareCount), 1);
    for (let i = 0; i < lamps.length; i++) {
      this.flarePos.setXYZ(i, this.lampHeads[i * 3], this.lampHeads[i * 3 + 1] - 0.12, this.lampHeads[i * 3 + 2]);
      this.flareDir.setXYZ(i, 0, -1, 0);
      this.flareColor.setXYZ(i, LAMP_COLOR.r * 2.4, LAMP_COLOR.g * 2.4, LAMP_COLOR.b * 2.4);
      flareSize.setX(i, 2.6);
    }
    for (let c = 0; c < this.maxCars; c++) {
      for (let k = 0; k < 4; k++) flareSize.setX(lamps.length + c * 4 + k, k < 2 ? 1.25 : 0.55);
    }
    flareGeo.setAttribute('position', this.flarePos);
    flareGeo.setAttribute('aDir', this.flareDir);
    flareGeo.setAttribute('aColor', this.flareColor);
    flareGeo.setAttribute('aSize', flareSize);
    this.flarePos.setUsage(THREE.DynamicDrawUsage);
    this.flareDir.setUsage(THREE.DynamicDrawUsage);
    this.flareColor.setUsage(THREE.DynamicDrawUsage);
    this.flareUniforms = { uScale: { value: 600 } };
    this.flares = new THREE.Points(
      flareGeo,
      new THREE.ShaderMaterial({
        uniforms: this.flareUniforms,
        vertexShader: `
          uniform float uScale;
          attribute vec3 aDir;
          attribute vec3 aColor;
          attribute float aSize;
          varying vec3 vColor;
          void main() {
            vec3 toCam = cameraPosition - position;
            float dist = max(length(toCam), 0.001);
            vec3 V = toCam / dist;
            // Directional lamps (headlights, tail lights, lamp hoods) fade when seen from behind.
            float facing = smoothstep(-0.15, 0.55, dot(aDir, V));
            // Nudge toward the camera so the halo never clips into the bodywork around the lens.
            vec3 p = position + V * min(0.35, dist * 0.5);
            vec4 mv = viewMatrix * vec4(p, 1.0);
            gl_Position = projectionMatrix * mv;
            float px = aSize * uScale / max(-mv.z, 0.1);
            // Far lamps shrink to small sparkling points instead of vanishing.
            gl_PointSize = clamp(px, 2.5, 220.0);
            float sizeComp = clamp(px / 2.5, 0.25, 1.0);
            // Up close you look into the lens itself; the glare is for lamps further away.
            float nearLens = aSize < 2.0 ? mix(1.0, 0.16, smoothstep(30.0, 170.0, px)) : 1.0;
            vColor = aColor * facing * sizeComp * nearLens;
          }
        `,
        fragmentShader: `
          varying vec3 vColor;
          void main() {
            vec2 c = gl_PointCoord * 2.0 - 1.0;
            float r2 = dot(c, c);
            if (r2 > 1.0) discard;
            float core = exp(-r2 * 26.0);
            float halo = exp(-r2 * 5.0) * 0.22 * (1.0 - r2);
            gl_FragColor = vec4(vColor * (core + halo), 1.0);
          }
        `,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      })
    );
    this.flares.frustumCulled = false;
    this.flares.renderOrder = 3;
    this.group.add(this.flares);
  }

  /** Scale headlight brightness (fresh snow throws the low beams back much harder than asphalt). */
  setHeadlightGain(gain: number): void {
    this.headlightUniforms.uHlColor.value.set('#eef3ff').multiplyScalar(gain);
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.group.visible = on;
    if (!on) this.headlightUniforms.uHlCount.value = 0;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** Number of real (non-decal) light sources this system adds while enabled. */
  get realLightCount(): number {
    return this.lampLights.length;
  }

  /** Patch every lit material under `root` (world, player, opponents, ghost) with the headlight term. */
  patchScene(root: THREE.Object3D): number {
    let patched = 0;
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) if (patchMaterialForHeadlights(m, this.headlightUniforms)) patched++;
    });
    return patched;
  }

  update(dt: number, camera: THREE.PerspectiveCamera, renderHeightPx: number, cars: NightCarState[]): void {
    if (!this.enabled) return;

    this.flareUniforms.uScale.value = renderHeightPx / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5));

    // --- Street lamps: real lights go to the lamps nearest a point just ahead of the camera ---
    camera.getWorldDirection(this.tmpV);
    this.tmpFocus.copy(camera.position).addScaledVector(this.tmpV, 14);
    const pooled = this.lampLights.length;
    const found = selectNearest(this.lampHeads, this.tmpFocus, pooled + 1, this.nearestIdx, this.nearestDist);
    const nextUnlit = found > pooled ? this.nearestDist[pooled] : Infinity;
    this.lampPoolFade.fill(1);
    for (let i = 0; i < pooled; i++) {
      const light = this.lampLights[i];
      if (i >= found) {
        light.intensity = 0;
        continue;
      }
      const lampIdx = this.nearestIdx[i];
      const w = poolLightWeight(this.nearestDist[i], nextUnlit, 10);
      light.intensity = 155 * w;
      light.position.fromArray(this.lampHeads, lampIdx * 3);
      light.target.position.set(light.position.x, light.position.y - 6, light.position.z);
      light.target.updateMatrixWorld();
      this.lampPoolFade[lampIdx] = 1 - w;
    }
    for (let i = 0; i < this.lampCount; i++) {
      const f = this.lampPoolFade[i] * 0.28;
      this.lampPoolColor.setXYZ(i, LAMP_COLOR.r * f, LAMP_COLOR.g * f, LAMP_COLOR.b * f);
    }
    this.lampPoolColor.needsUpdate = true;

    // --- Cars: headlights, flares, tail-light spill ---
    const flareBase = this.lampCount;
    const brakeRate = Math.min(1, dt * 12);
    const hl = this.headlightUniforms;
    let hlSlot = 0;
    for (let c = 0; c < this.maxCars; c++) {
      const car = cars[c];
      const fi = flareBase + c * 4;
      const visible = !!car && car.active && car.rig.root.visible;
      if (!visible) {
        for (let k = 0; k < 4; k++) this.flareColor.setXYZ(fi + k, 0, 0, 0);
        this.tailPoolColor.setXYZ(c, 0, 0, 0);
        this.tmpMat.makeScale(0, 0, 0);
        this.tailPools.setMatrixAt(c, this.tmpMat);
        continue;
      }
      const body = car.rig.bodyGroup;
      body.updateWorldMatrix(true, false);
      const m = body.matrixWorld;

      if (hlSlot < MAX_HEADLIGHT_CARS) {
        hl.uHlInv.value[hlSlot].copy(m).invert();
        hl.uHlPos.value[hlSlot].copy(HEADLIGHT_SOURCE_LOCAL).applyMatrix4(m);
        hl.uHlIntensity.value[hlSlot] = c === 0 ? 7.5 : 6.0;
        hlSlot++;
      }

      // Forward / backward unit vectors of the body
      this.tmpV2.set(-m.elements[8], -m.elements[9], -m.elements[10]).normalize();
      for (let k = 0; k < 2; k++) {
        this.tmpV.copy(HEADLIGHT_LOCAL[k]).applyMatrix4(m);
        this.flarePos.setXYZ(fi + k, this.tmpV.x, this.tmpV.y, this.tmpV.z);
        this.flareDir.setXYZ(fi + k, this.tmpV2.x, this.tmpV2.y, this.tmpV2.z);
        this.flareColor.setXYZ(fi + k, HEAD_COLOR.r * 3.2, HEAD_COLOR.g * 3.2, HEAD_COLOR.b * 3.2);
      }
      this.brakeGlow[c] += ((car.braking ? 1 : 0) - this.brakeGlow[c]) * brakeRate;
      const tail = 0.55 + this.brakeGlow[c] * 1.45;
      for (let k = 0; k < 2; k++) {
        this.tmpV.copy(TAILLIGHT_LOCAL[k]).applyMatrix4(m);
        this.flarePos.setXYZ(fi + 2 + k, this.tmpV.x, this.tmpV.y, this.tmpV.z);
        this.flareDir.setXYZ(fi + 2 + k, -this.tmpV2.x, -this.tmpV2.y, -this.tmpV2.z);
        this.flareColor.setXYZ(fi + 2 + k, 1.6 * tail, 0.05 * tail, 0.06 * tail);
      }

      // Tail-light spill: flat ellipse on the asphalt just behind the rear bumper.
      const root = car.rig.root;
      this.tmpMat.compose(
        this.tmpV.set(0, 0.03, 3.0).applyMatrix4(root.matrixWorld),
        this.tmpQuat.setFromAxisAngle(this.tmpScale.set(0, 1, 0), root.rotation.y),
        this.tmpScale.set(3.4, 1, 3.2)
      );
      this.tailPools.setMatrixAt(c, this.tmpMat);
      const spill = 0.05 + this.brakeGlow[c] * 0.16;
      this.tailPoolColor.setXYZ(c, spill, spill * 0.03, spill * 0.03);
    }
    hl.uHlCount.value = hlSlot;
    this.tailPools.instanceMatrix.needsUpdate = true;
    this.tailPoolColor.needsUpdate = true;
    this.flarePos.needsUpdate = true;
    this.flareDir.needsUpdate = true;
    this.flareColor.needsUpdate = true;
  }
}
