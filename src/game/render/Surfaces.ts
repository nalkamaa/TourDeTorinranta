import * as THREE from 'three';

/** Photo-scanned surfaces in public/textures (see scripts/fetch_surfaces.py). */
export type SurfaceName =
  | 'asphalt'
  | 'sidewalk'
  | 'setts'
  | 'plaster'
  | 'brick'
  | 'boards'
  | 'concrete'
  | 'formwork'
  | 'grass'
  | 'leaves'
  | 'granite'
  | 'rubble';

export interface SurfaceMaps {
  col: THREE.Texture;
  nor: THREE.Texture;
  /** r = occlusion, g = roughness, b = metalness */
  arm: THREE.Texture;
}

export class SurfaceLibrary {
  readonly maps = new Map<SurfaceName, SurfaceMaps>();
  cracked!: { col: THREE.Texture; nor: THREE.Texture };

  async load(anisotropy: number): Promise<void> {
    const loader = new THREE.TextureLoader();
    const tex = async (file: string, color: boolean) => {
      const t = await loader.loadAsync(`./textures/${file}.webp`);
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.anisotropy = anisotropy;
      return t;
    };
    const names: SurfaceName[] = ['asphalt', 'sidewalk', 'setts', 'plaster', 'brick', 'boards', 'concrete', 'formwork', 'grass', 'leaves', 'granite', 'rubble'];
    await Promise.all([
      ...names.map(async (n) => {
        const [col, nor, arm] = await Promise.all([tex(`${n}_col`, true), tex(`${n}_nor`, false), tex(`${n}_arm`, false)]);
        this.maps.set(n, { col, nor, arm });
      }),
      (async () => {
        const [col, nor] = await Promise.all([tex('cracked_col', true), tex('cracked_nor', false)]);
        this.cracked = { col, nor };
      })(),
    ]);
  }

  get(name: SurfaceName): SurfaceMaps {
    return this.maps.get(name)!;
  }
}

export interface SurfaceOptions {
  /** Lay the texture flat on the ground: tile size in metres. */
  world?: number;
  /** Rotation of the ground texture, radians (the city grid is turned from north). */
  angle?: number;
  /** Or: how many times the texture repeats per unit of the model's own UVs. */
  repeat?: [number, number];
  /** Quarter-turn the texture (vertical boards). */
  turn?: boolean;
  /** Keep only the texture's light and dark and use this colour instead of its own. */
  color?: string;
  /** Multiplies the texture's own colour. */
  tint?: [number, number, number];
  normal?: number;
  roughness?: number;
  envMapIntensity?: number;
  /** Strength of the large, soft light-dark patches that hide the tiling. */
  macro?: number;
  /** Second texture that takes over in patches (fallen leaves on grass). */
  blend?: { maps: SurfaceMaps; amount: number; tint?: [number, number, number] };
  /** Extra GLSL run after the colour is known. May change `diffuseColor` and `surfRough`. */
  extra?: string;
  extraUniforms?: Record<string, THREE.IUniform>;
  key?: string;
}

export const SURFACE_NOISE_GLSL = /* glsl */ `
float sHash(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.53);
  return fract(p.x * p.y);
}
float sNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(sHash(i), sHash(i + vec2(1.0, 0.0)), u.x), mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float sFbm(vec2 p) {
  return sNoise(p) * 0.55 + sNoise(p * 2.13 + 17.1) * 0.30 + sNoise(p * 4.37 - 9.7) * 0.15;
}
`;

/**
 * Replaces a three.js shader include with its own source plus `after`, then switches the chunk off, so a
 * later patch that hooks the same include (snow) still runs after ours.
 */
export function takeOverChunk(source: string, chunk: 'map_fragment' | 'normal_fragment_maps', define: string, after: string): string {
  return source.replace(`#include <${chunk}>`, `${THREE.ShaderChunk[chunk]}\n${after}\n#undef ${define}\n#include <${chunk}>`);
}

export function applySurface(mat: THREE.MeshStandardMaterial, maps: SurfaceMaps, o: SurfaceOptions): void {
  mat.map = maps.col;
  mat.normalMap = maps.nor;
  mat.roughnessMap = maps.arm;
  mat.color.set('#ffffff');
  mat.roughness = 1;
  mat.metalness = 0;
  mat.normalScale.setScalar(o.normal ?? 1);
  mat.envMapIntensity = o.envMapIntensity ?? 1;
  const uniforms: Record<string, THREE.IUniform> = {
    uSurfTint: { value: new THREE.Vector3(...(o.color ? new THREE.Color(o.color).toArray() : (o.tint ?? [1, 1, 1]))) },
    uSurfMacro: { value: o.macro ?? 0.25 },
    uSurfRough: { value: o.roughness ?? 1 },
    ...(o.blend
      ? {
          uBlendMap: { value: o.blend.maps.col },
          uBlendTint: { value: new THREE.Vector3(...(o.blend.tint ?? [1, 1, 1])) },
          uBlendAmount: { value: o.blend.amount },
        }
      : {}),
    ...o.extraUniforms,
  };
  const uvExpr = o.world
    ? `mat2(${Math.cos(o.angle ?? 0).toFixed(5)}, ${Math.sin(o.angle ?? 0).toFixed(5)}, ${(-Math.sin(o.angle ?? 0)).toFixed(5)}, ${Math.cos(o.angle ?? 0).toFixed(5)}) * vec2(surfW.x, -surfW.z) / ${o.world.toFixed(4)}`
    : `${o.turn ? 'uv.yx' : 'uv'} * vec2(${(o.repeat ?? [1, 1]).map((v) => v.toFixed(4)).join(', ')})`;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSurfW;\nvarying vec2 vSurfUv;')
      .replace(
        '#include <uv_vertex>',
        `#include <uv_vertex>
        vec3 surfW = (modelMatrix * vec4(position, 1.0)).xyz;
        vSurfW = surfW;
        vSurfUv = uv;
        vMapUv = ${uvExpr};
        vNormalMapUv = vMapUv;
        vRoughnessMapUv = vMapUv;`
      );
    let fs = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
      uniform vec3 uSurfTint;
      uniform float uSurfMacro;
      uniform float uSurfRough;
      ${o.blend ? 'uniform sampler2D uBlendMap;\nuniform vec3 uBlendTint;\nuniform float uBlendAmount;' : ''}
      varying vec3 vSurfW;
      varying vec2 vSurfUv;
      ${SURFACE_NOISE_GLSL}
      ${o.extraUniforms ? Object.keys(o.extraUniforms).map((k) => (o.extraUniforms![k].value instanceof THREE.Texture ? `uniform sampler2D ${k};` : o.extraUniforms![k].value instanceof THREE.Vector4 ? `uniform vec4 ${k};` : `uniform float ${k};`)).join('\n') : ''}`
    );
    fs = takeOverChunk(
      fs,
      'map_fragment',
      'USE_MAP',
      `
      float surfRough = uSurfRough;
      float surfBump = 1.0;
      vec2 surfP = abs(vNormal.y) > -1.0 ? vSurfW.xz + vSurfW.y * 0.7 : vSurfW.xz;
      ${o.color ? 'diffuseColor.rgb = uSurfTint * clamp(dot(diffuseColor.rgb, vec3(0.3333)) / max(dot(textureLod(map, vec2(0.5), 12.0).rgb, vec3(0.3333)), 0.001), 0.0, 2.2);' : 'diffuseColor.rgb *= uSurfTint;'}
      ${
        o.blend
          ? `float blendN = sFbm(surfP * 0.23) * 0.7 + sNoise(surfP * 1.9) * 0.3;
      float blendK = smoothstep(1.0 - uBlendAmount - 0.12, 1.0 - uBlendAmount + 0.12, blendN);
      diffuseColor.rgb = mix(diffuseColor.rgb, texture2D(uBlendMap, vMapUv * 0.83 + 0.37).rgb * uBlendTint, blendK);`
          : ''
      }
      float macroN = sFbm(surfP * 0.11) * 0.65 + sFbm(surfP * 0.53 + 4.0) * 0.35;
      diffuseColor.rgb *= 1.0 + (macroN - 0.5) * 2.0 * uSurfMacro;
      ${o.extra ?? ''}
      `
    );
    fs = fs.replace(
      '#include <normal_fragment_maps>',
      '#define normalScale (normalScale * surfBump)\n#include <normal_fragment_maps>\n#undef normalScale'
    );
    shader.fragmentShader = fs.replace(
      '#include <roughnessmap_fragment>',
      '#define roughness surfRough\n#include <roughnessmap_fragment>\n#undef roughness\nroughnessFactor = clamp(roughnessFactor, 0.05, 1.0);'
    );
  };
  mat.customProgramCacheKey = () => `surface|${o.key ?? mat.name}`;
  mat.needsUpdate = true;
}

const ROAD_GLSL = /* glsl */ `
  float across = (vSurfUv.x - 0.5) * 12.0;          // metres from the centre line
  float along = (1.0 - vSurfUv.y) * 10.0;           // metres from the start line
  float fine = sNoise(vSurfW.xz * 9.0);

  // Resurfaced strips and squares: slightly different asphalt with a sealed seam.
  vec2 cell = vec2(floor(along / 17.0), floor((across + 6.0) / 3.0));
  float pick = sHash(cell + 3.7);
  if (pick > 0.80) {
    vec2 q = vec2(fract(along / 17.0) * 17.0, fract((across + 6.0) / 3.0) * 3.0);
    vec2 lo = vec2(1.0 + 6.0 * sHash(cell + 1.3), 0.25);
    vec2 hi = vec2(9.0 + 7.0 * sHash(cell + 5.1), 2.75);
    vec2 inside = min(q - lo, hi - q);
    float e = min(inside.x, inside.y) + (sNoise(vSurfW.xz * 2.7) - 0.5) * 0.06;
    float w = fwidth(e) + 0.005;
    float in01 = smoothstep(-w, w, e);
    diffuseColor.rgb *= mix(1.0, pick > 0.9 ? 0.74 : 1.16, in01);
    float seam = (1.0 - smoothstep(0.02, 0.05 + w, abs(e))) * (0.05 / (0.05 + w));
    diffuseColor.rgb *= 1.0 - 0.5 * seam;
    surfRough *= 1.0 - 0.35 * seam;
  }

  // Cracked stretches.
  float crackZone = smoothstep(0.55, 0.78, sFbm(vSurfW.xz * 0.055 + 9.0)) * 0.7;
  if (crackZone > 0.0) {
    vec3 ck = texture2D(uCracked, vSurfW.xz / 4.1).rgb;
    float ckMean = 0.105;
    diffuseColor.rgb *= mix(1.0, clamp(dot(ck, vec3(0.333)) / ckMean, 0.25, 1.15), crackZone);
  }

  // Rubber laid down along the racing line, heavier where everybody brakes.
  vec4 line = texture2D(uRaceLine, vec2(along / uTrackLength, 0.5));
  if (uUseLine > 0.5) {
    float off = across - line.r;
    float wide = exp(-off * off / 2.6);
    float tyreA = exp(-pow(off - 0.78, 2.0) / 0.085);
    float tyreB = exp(-pow(off + 0.78, 2.0) / 0.085);
    float streak = 0.55 + 0.45 * sNoise(vec2(off * 14.0, along * 0.05));
    float rubber = clamp((wide * 0.34 + (tyreA + tyreB) * (0.16 + 0.55 * line.g)) * streak, 0.0, 0.85);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.022, 0.022, 0.024), rubber);
    surfRough *= 1.0 - 0.22 * rubber;
  }

  // Dust and grit swept to the edges, oil in the middle of the lane.
  float edge = smoothstep(4.6, 6.0, abs(across) + (sNoise(vSurfW.xz * 0.8) - 0.5) * 0.8);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.165, 0.145, 0.118) * (0.75 + 0.5 * fine), edge * 0.55);
  surfRough = mix(surfRough, 1.0, edge * 0.7);
  float stain = smoothstep(0.62, 0.80, sFbm(vSurfW.xz * vec2(0.31, 0.29) + 31.0));
  diffuseColor.rgb *= 1.0 - 0.16 * stain;
`;

/** Racing-line texture for the road: r = metres off the centre line, g = braking 0..1. */
export function makeRaceLineTexture(lateral: number[], curvature: number[]): THREE.DataTexture {
  const n = lateral.length;
  const data = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    // Cars brake for the bends just ahead.
    let ahead = 0;
    for (let k = 1; k < 16; k++) ahead = Math.max(ahead, Math.abs(curvature[(i + k) % n]) * (1 - k / 22));
    data[i * 4] = lateral[i];
    data[i * 4 + 1] = THREE.MathUtils.smoothstep(ahead, 0.012, 0.05);
    data[i * 4 + 3] = 1;
  }
  const half = new Uint16Array(data.length);
  for (let i = 0; i < data.length; i++) half[i] = THREE.DataUtils.toHalfFloat(data[i]);
  const tex = new THREE.DataTexture(half, n, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.magFilter = tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export interface RoadUniforms {
  [key: string]: THREE.IUniform;
  uRaceLine: { value: THREE.Texture };
  uTrackLength: { value: number };
  uUseLine: { value: number };
}

export function createRoadUniforms(lib: SurfaceLibrary, trackLength: number): RoadUniforms {
  return {
    uCracked: { value: lib.cracked.col },
    uRaceLine: { value: makeRaceLineTexture([0], [0]) },
    uTrackLength: { value: trackLength },
    uUseLine: { value: 0 },
  };
}

export function applyRoadSurface(mat: THREE.MeshStandardMaterial, lib: SurfaceLibrary, uniforms: RoadUniforms): void {
  applySurface(mat, lib.get('asphalt'), {
    world: 1.7,
    angle: 0.4,
    color: '#7a7774',
    normal: 0.75,
    roughness: 0.92,
    macro: 0.16,
    envMapIntensity: 0.9,
    extra: ROAD_GLSL,
    extraUniforms: uniforms,
    key: 'road',
  });
}
