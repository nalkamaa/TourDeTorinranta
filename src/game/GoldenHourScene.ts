import type { CarPaint, PaintFinish } from './Garage';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { PropInstanceMeta, TrackMeta } from './TrackSpline';
import { taillightIntensity } from './CarLights';
import { Snowfall, SnowUniforms, createSnowUniforms, patchWorldForSnow } from './WinterScene';

export interface CarRig {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  wheels: {
    fl: THREE.Object3D | null;
    fr: THREE.Object3D | null;
    rl: THREE.Object3D | null;
    rr: THREE.Object3D | null;
  };
  paintMat: THREE.MeshStandardMaterial | null;
  taillightMat: THREE.MeshStandardMaterial | null;
}

export interface PaintOption {
  name: string;
  hex: string;
}

/** Scene environment (sky reflection) strength at night; kept low so roads and cars do not mirror the dark sky. */
const NIGHT_ENV_INTENSITY = 0.6;

export const PORSCHE_PAINTS: PaintOption[] = [
  { name: 'Guards Red', hex: '#c40c26' },
  { name: 'GT Silver', hex: '#a6acb5' },
  { name: 'Gentian Blue', hex: '#14387d' },
  { name: 'Racing Yellow', hex: '#f2c118' },
];

/** Surface of each paint finish; every value is set each time, so switching back restores the showroom gloss. */
const PAINT_FINISH: Record<PaintFinish, { roughness: number; metalness: number; clearcoat: number; iridescence: number }> = {
  gloss: { roughness: 0.13, metalness: 0.26, clearcoat: 1, iridescence: 0 },
  metallic: { roughness: 0.22, metalness: 0.85, clearcoat: 1, iridescence: 0 },
  matte: { roughness: 0.75, metalness: 0.1, clearcoat: 0, iridescence: 0 },
  pearl: { roughness: 0.18, metalness: 0.35, clearcoat: 1, iridescence: 0.4 },
  aurora: { roughness: 0.15, metalness: 0.5, clearcoat: 1, iridescence: 1 },
};

const auroraUniforms = new WeakMap<THREE.Material, { value: number }>();

/** Northern-lights paint: the colour drifts from green to blue to violet as the panel turns away from the viewer. */
function auroraUniform(mat: THREE.MeshStandardMaterial): { value: number } {
  let uniform = auroraUniforms.get(mat);
  if (uniform) return uniform;
  uniform = { value: 0 };
  auroraUniforms.set(mat, uniform);
  const prevCompile = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile?.call(mat, shader, renderer);
    shader.uniforms.uAurora = uniform;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uAurora;')
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        if (uAurora > 0.0) {
          float turn = 1.0 - clamp(abs(dot(normal, normalize(vViewPosition))), 0.0, 1.0);
          vec3 shifted = mix(vec3(0.03, 0.72, 0.38), vec3(0.02, 0.22, 0.85), smoothstep(0.08, 0.42, turn));
          shifted = mix(shifted, vec3(0.42, 0.04, 0.8), smoothstep(0.4, 0.75, turn));
          diffuseColor.rgb = mix(diffuseColor.rgb, shifted, uAurora);
        }`
      );
  };
  const prevKey = mat.customProgramCacheKey.bind(mat);
  mat.customProgramCacheKey = () => `${prevKey()}|aurora`;
  return uniform;
}

/** Paint the car body: colour plus surface finish. */
export function applyCarPaint(mat: THREE.MeshStandardMaterial, paint: CarPaint): void {
  const f = PAINT_FINISH[paint.finish];
  mat.color.set(paint.hex);
  mat.roughness = f.roughness;
  mat.metalness = f.metalness;
  auroraUniform(mat).value = paint.finish === 'aurora' ? 1 : 0;
  if ((mat as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) {
    const phys = mat as THREE.MeshPhysicalMaterial;
    phys.clearcoat = f.clearcoat;
    phys.iridescence = f.iridescence;
    phys.iridescenceIOR = 1.8;
    phys.iridescenceThicknessRange = [180, 520];
  }
  mat.needsUpdate = true;
}

interface PBRMapSet {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  emissiveMap?: THREE.CanvasTexture;
}

/**
 * RenderPass subclass that snapshots exact scene draw calls & triangles before post-processing passes run.
 */
class StatsRenderPass extends RenderPass {
  lastDrawCalls = 0;
  lastTriangles = 0;

  override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean
  ): void {
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    this.lastDrawCalls = renderer.info.render.calls;
    this.lastTriangles = renderer.info.render.triangles;
  }
}

// Fast deterministic PRNG (Mulberry32)
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class GoldenHourScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly sunDir = new THREE.Vector3(-0.88, 0.13, -0.45).normalize();

  private readonly composer: EffectComposer;
  private readonly renderPass: StatsRenderPass;
  private readonly bloomPass: UnrealBloomPass;
  private readonly maxAnisotropy: number;

  private sunElevationDeg = 7.5;
  private readonly sunAzimuthRad = Math.atan2(-0.45, -0.88); // WNW 297 deg

  // Night mode: a high cool moon over the estuary replaces the sun as the shadow-casting key light
  private nightMode = false;
  // Winter preset: snow cover in every world material, falling snow and a frozen estuary
  private winterMode = false;
  readonly snowUniforms: SnowUniforms = createSnowUniforms();
  readonly snowfall = new Snowfall();
  readonly moonDir = new THREE.Vector3(0.55, 0.32, 0.77).normalize();
  private playerHeadLight: THREE.SpotLight | null = null;
  private readonly headlightMats: THREE.MeshStandardMaterial[] = [];

  private skyUniforms: {
    uSunDir: { value: THREE.Vector3 };
    uSunElev: { value: number };
    uTime: { value: number };
    uEnvBake: { value: number };
    uNight: { value: number };
    uMoonDir: { value: THREE.Vector3 };
  } | null = null;
  private skyMat: THREE.ShaderMaterial | null = null;
  private skyMesh: THREE.Mesh | null = null;
  private waterMesh: THREE.Mesh | null = null;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private pmremRebakeTimer: number | null = null;

  private waterUniforms: {
    uTime: { value: number };
    uSunDir: { value: THREE.Vector3 };
    uSunElev: { value: number };
    uNight: { value: number };
    uMoonDir: { value: THREE.Vector3 };
    uWinter: { value: number };
    uKeyCol: { value: THREE.Vector3 };
    uHemiCol: { value: THREE.Vector3 };
  } | null = null;

  private sunGlareSprite: THREE.Sprite | null = null;
  private carRig: CarRig | null = null;
  private readonly windowEmissiveMats: Array<{ mat: THREE.MeshStandardMaterial; baseIntensity: number }> = [];
  private lampGlowMat: THREE.MeshStandardMaterial | null = null;
  private readonly brakeRotorMats: THREE.MeshStandardMaterial[] = [];
  private brakeRotorHeat = 0;
  private lastEnvTimeSec = -1;

  // Scratch vectors for true light-space shadow texel snapping
  private readonly tmpLightRight = new THREE.Vector3();
  private readonly tmpLightUp = new THREE.Vector3();
  private readonly tmpWorldUp = new THREE.Vector3(0, 1, 0);

  // Shared 256x256 tileable noise canvas for fast organic texture synthesis
  private noiseCanvas256: HTMLCanvasElement | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
    });
    const pr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.04;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.maxAnisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2('#96583e', 0.00024);

    this.camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.3, 3400);

    // Directional Golden-Hour Sun (tuned for 7.5 deg grazing light with zero terrain acne)
    this.sunLight = new THREE.DirectionalLight('#ffb466', 3.4);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 6;
    this.sunLight.shadow.camera.far = 270;
    const d = 76;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.00065;
    this.sunLight.shadow.normalBias = 0.042;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // Warm golden sky fill + dark asphalt ground bounce (keeps car sills & shadows rich and grounded)
    this.hemiLight = new THREE.HemisphereLight('#ffc692', '#161b26', 0.84);
    this.scene.add(this.hemiLight);

    // Post-processing pipeline (HalfFloat MSAA render target + half-res UnrealBloom + ACES OutputPass)
    const rt = new THREE.WebGLRenderTarget(
      Math.max(1, Math.floor(window.innerWidth * pr)),
      Math.max(1, Math.floor(window.innerHeight * pr)),
      {
        type: THREE.HalfFloatType,
        samples: this.renderer.capabilities.isWebGL2 ? 4 : 0,
      }
    );
    this.composer = new EffectComposer(this.renderer, rt);
    this.composer.setPixelRatio(pr);
    this.composer.setSize(window.innerWidth, window.innerHeight);

    this.renderPass = new StatsRenderPass(this.scene, this.camera);
    this.composer.addPass(this.renderPass);

    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(
        Math.max(1, Math.floor(window.innerWidth * 0.5)),
        Math.max(1, Math.floor(window.innerHeight * 0.5))
      ),
      0.22, // strength (crisp golden halo on sun disc, taillights, brake rotors & start lights)
      0.38, // radius
      1.05  // threshold (keeps plaster, clouds & horizon crisp with zero blowout)
    );
    this.composer.addPass(this.bloomPass);

    const outputPass = new OutputPass();
    this.composer.addPass(outputPass);

    this.buildSkyAndEnv();
    this.buildWaterPlane();
    this.buildSunGlare();
    this.setSunElevationDeg(7.5, false);
  }

  get lastDrawCalls(): number {
    return this.renderPass.lastDrawCalls;
  }

  get lastTriangles(): number {
    return this.renderPass.lastTriangles;
  }

  // =========================================================================
  // 1. Volumetric-Look Golden-Hour Cloud Sky Dome + PMREM Environment Baking
  // =========================================================================
  private buildSkyAndEnv(): void {
    const skyGeo = new THREE.SphereGeometry(2200, 48, 28);
    this.skyUniforms = {
      uSunDir: { value: this.sunDir.clone() },
      uSunElev: { value: 7.5 },
      uTime: { value: 0.0 },
      uEnvBake: { value: 0.0 },
      uNight: { value: 0.0 },
      uMoonDir: { value: this.moonDir.clone() },
    };

    this.skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: this.skyUniforms,
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldDir = normalize(position);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 uSunDir;
        uniform float uSunElev;
        uniform float uTime;
        uniform float uEnvBake;
        uniform float uNight;
        uniform vec3 uMoonDir;
        varying vec3 vWorldDir;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }

        float valueNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          float a = hash21(i);
          float b = hash21(i + vec2(1.0, 0.0));
          float c = hash21(i + vec2(0.0, 1.0));
          float d = hash21(i + vec2(1.0, 1.0));
          return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
        }

        float fbmClouds(vec2 p) {
          mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
          float v = 0.0;
          float amp = 0.52;
          for (int i = 0; i < 4; i++) {
            v += amp * valueNoise(p);
            p = rot * p * 2.04 + vec2(13.7, 9.2);
            amp *= 0.48;
          }
          return v;
        }

        float ridgedDetail(vec2 p) {
          mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
          float v = 0.0;
          float amp = 0.56;
          for (int i = 0; i < 3; i++) {
            float n = 1.0 - abs(valueNoise(p) * 2.0 - 1.0);
            v += amp * n * n;
            p = rot * p * 2.12 + vec2(5.4, 11.8);
            amp *= 0.45;
          }
          return v;
        }

        // Exact horizon color shared 1:1 with waterMat so water edge melts seamlessly at ANY camera altitude
        vec3 evalHorizonExact(vec3 dir, vec3 sunD, float dayFrac) {
          vec3 horizon = mix(vec3(0.860, 0.340, 0.115), vec3(0.920, 0.700, 0.440), dayFrac);
          vec3 glowHorizon = mix(vec3(1.08, 0.42, 0.08), vec3(1.04, 0.74, 0.38), dayFrac);
          vec3 hDir = normalize(vec3(dir.x, 0.0, dir.z) + vec3(0.00001, 0.0, 0.0));
          float sunAmtH = max(dot(hDir, sunD), 0.0);
          vec3 col = horizon;
          col += vec3(1.05, 0.38, 0.06) * pow(sunAmtH, 6.5) * mix(0.28, 0.13, dayFrac);
          col += vec3(1.15, 0.48, 0.09) * pow(sunAmtH, 36.0) * mix(0.36, 0.17, dayFrac);
          vec3 horizBlend = mix(horizon, glowHorizon * 0.90, pow(sunAmtH, 2.8) * 0.50);
          return mix(col, horizBlend, 0.28);
        }


        // Night horizon shared 1:1 by sky dome and water: warm sodium light-pollution dome + cool moon side
        vec3 evalNightHorizon(vec3 dir, vec3 moonD) {
          vec3 hDir = normalize(vec3(dir.x, 0.0, dir.z) + vec3(0.00001, 0.0, 0.0));
          vec3 mH = normalize(vec3(moonD.x, 0.0, moonD.z) + vec3(0.00001, 0.0, 0.0));
          float moonH = max(dot(hDir, mH), 0.0);
          vec3 col = vec3(0.064, 0.044, 0.040);
          col += vec3(0.018, 0.024, 0.040) * pow(moonH, 3.0);
          return col;
        }

        // Clear Nordic autumn night: indigo zenith, stars, a cool moon and city-lit cloud bellies
        vec3 evalNightSky(vec3 dir) {
          vec3 moonD = normalize(uMoonDir);
          float h = dir.y;
          vec3 horizon = evalNightHorizon(dir, moonD);
          if (h < 0.0) {
            if (uEnvBake > 0.5) {
              return mix(horizon * 0.5, vec3(0.006, 0.006, 0.008), smoothstep(0.0, -0.09, h));
            }
            return mix(horizon, vec3(0.004, 0.006, 0.011), smoothstep(-0.18, -0.45, h));
          }

          float hC = clamp(h, 0.0, 1.0);
          vec3 midSky = vec3(0.013, 0.019, 0.044);
          vec3 zenith = vec3(0.0030, 0.0058, 0.019);
          vec3 col = mix(horizon, midSky, smoothstep(0.0, 0.22, hC));
          col = mix(col, zenith, smoothstep(0.16, 0.70, hC));

          float moonAmt = max(dot(dir, moonD), 0.0);
          col += vec3(0.030, 0.040, 0.070) * pow(moonAmt, 10.0);
          col += vec3(0.090, 0.105, 0.140) * pow(moonAmt, 160.0);

          float stars = 0.0;
          if (uEnvBake < 0.5) {
            vec3 sp = dir * 310.0;
            vec3 cell = floor(sp);
            vec3 f = fract(sp) - 0.5;
            float rnd = hash21(cell.xy + cell.z * 17.13);
            if (rnd > 0.962) {
              vec3 off = vec3(hash21(cell.yz + 3.1), hash21(cell.zx + 7.7), hash21(cell.xy + 11.3)) - 0.5;
              float d = length(f - off * 0.55);
              float mag = (rnd - 0.962) / 0.038;
              float tw = 0.72 + 0.28 * sin(uTime * (1.3 + mag * 3.1) + rnd * 91.0);
              stars = smoothstep(0.24, 0.0, d) * (0.18 + mag * mag * 1.5) * tw;
            }
            stars *= smoothstep(0.05, 0.34, h) * (1.0 - pow(moonAmt, 40.0));
          }

          if (h > 0.003) {
            vec2 cloudUV = dir.xz / (h + 0.16);
            vec2 drift = vec2(uTime * 0.0032, uTime * 0.0012);
            vec2 p1 = cloudUV * 0.40 + drift;
            vec2 p2 = cloudUV * 0.90 - drift * 0.55 + vec2(4.2, -3.1);
            float macro = fbmClouds(p1 * 0.76);
            float billow = ridgedDetail(p2 + vec2(macro * 0.90, -macro * 0.70));
            float rawDensity = macro * 0.64 + billow * 0.36;
            float coverage = smoothstep(0.47, 0.71, rawDensity);
            float cirrus = smoothstep(0.50, 0.72, fbmClouds(cloudUV * vec2(0.24, 0.82) + drift * 0.45)) * 0.26;
            float cloudAlpha = clamp(coverage + cirrus * (1.0 - coverage * 0.62), 0.0, 1.0);

            vec2 moonStep = normalize(moonD.xz + vec2(0.0001)) * 0.18;
            float macroM = fbmClouds((p1 + moonStep) * 0.76);
            float billowM = ridgedDetail(p2 + moonStep * 1.45 + vec2(macroM * 0.90, -macroM * 0.70));
            float edgeDiff = clamp((rawDensity - (macroM * 0.64 + billowM * 0.36)) * 5.6 + 0.30, 0.0, 1.0);
            float thinEdge = 1.0 - smoothstep(0.47, 0.71, rawDensity);

            // Dark cloud bodies, warm sodium under-glow from the city near the horizon, silver moon-lit rims
            vec3 cloudCol = vec3(0.008, 0.010, 0.019);
            float lowGlow = 1.0 - smoothstep(0.02, 0.42, h);
            cloudCol += vec3(0.070, 0.040, 0.026) * lowGlow * (0.55 + 0.45 * thinEdge);
            cloudCol += vec3(0.050, 0.058, 0.080) * edgeDiff * (0.35 + 0.65 * thinEdge);
            cloudCol += vec3(0.30, 0.33, 0.40) * pow(moonAmt, 9.0) * (0.25 + thinEdge * 0.9);

            float mask = cloudAlpha * smoothstep(0.008, 0.14, h) * (1.0 - smoothstep(0.72, 0.99, h) * 0.22);
            col = mix(col, cloudCol, mask * 0.92);
            stars *= 1.0 - mask;

            // Moon disc with faint maria, glowing through thin cloud
            float disc = smoothstep(0.99978, 0.99986, moonAmt);
            if (disc > 0.0) {
              vec3 tangentU = normalize(cross(moonD, vec3(0.0, 1.0, 0.0)));
              vec3 tangentV = cross(tangentU, moonD);
              vec2 muv = vec2(dot(dir, tangentU), dot(dir, tangentV)) * 900.0;
              float maria = valueNoise(muv * 0.9 + 3.0) * 0.6 + valueNoise(muv * 2.3) * 0.4;
              vec3 moonCol = vec3(1.55, 1.58, 1.66) * (0.78 + 0.22 * smoothstep(0.35, 0.7, maria));
              col = mix(col, moonCol, disc * (1.0 - mask * 0.75));
            }
          }

          col += stars * vec3(0.86, 0.92, 1.08);
          float horizBand = exp(-abs(h) * 20.0);
          col = mix(col, horizon, horizBand * 0.30);
          return col;
        }

        void main() {
          vec3 dir = normalize(vWorldDir);
          if (uNight > 0.5) {
            gl_FragColor = vec4(evalNightSky(dir), 1.0);
            return;
          }
          vec3 sunD = normalize(uSunDir);
          float h = dir.y;
          float dayFrac = clamp((uSunElev - 1.5) / 22.5, 0.0, 1.0);

          // Rich Nordic Golden-Hour Rayleigh sky gradient (deep twilight indigo zenith -> slate violet -> warm amber horizon)
          vec3 zenithDusk = vec3(0.020, 0.046, 0.162);
          vec3 zenithDay  = vec3(0.092, 0.238, 0.520);
          vec3 zenith = mix(zenithDusk, zenithDay, dayFrac);

          vec3 midDusk = vec3(0.155, 0.128, 0.275);
          vec3 midDay  = vec3(0.355, 0.480, 0.675);
          vec3 midSky = mix(midDusk, midDay, dayFrac);

          vec3 horizon = mix(vec3(0.860, 0.340, 0.115), vec3(0.920, 0.700, 0.440), dayFrac);
          vec3 glowHorizon = mix(vec3(1.08, 0.42, 0.08), vec3(1.04, 0.74, 0.38), dayFrac);

          if (h < 0.0) {
            vec3 horizExact = evalHorizonExact(dir, sunD, dayFrac);
            if (uEnvBake > 0.5) {
              // PMREM env bake ONLY: dark Nordic asphalt bounce below horizon so car sills & dark glass stay deep!
              vec3 groundBounce = mix(vec3(0.016, 0.020, 0.030), vec3(0.038, 0.046, 0.060), dayFrac);
              gl_FragColor = vec4(mix(horizExact * 0.45, groundBounce, smoothstep(0.0, -0.09, h)), 1.0);
            } else {
              // Live sky dome: hold EXACT h=0 horizon color smoothly down to h=-0.18 (zero aerial horizon band!)
              vec3 deepSea = mix(vec3(0.05, 0.07, 0.12), vec3(0.14, 0.22, 0.30), dayFrac);
              gl_FragColor = vec4(mix(horizExact, deepSea, smoothstep(-0.18, -0.45, h)), 1.0);
            }
            return;
          }

          float hClamped = clamp(h, 0.0, 1.0);
          vec3 skyCol = mix(horizon, midSky, smoothstep(0.0, 0.19, hClamped));
          skyCol = mix(skyCol, zenith, smoothstep(0.14, 0.56, hClamped));

          // Tighter, richer amber-gold solar Mie scatter (stays warm gold through ACES, no pale white washout)
          float sunAmt = max(dot(dir, sunD), 0.0);
          float wideMie = pow(sunAmt, 6.5) * mix(0.28, 0.13, dayFrac);
          float midMie  = pow(sunAmt, 36.0) * mix(0.36, 0.17, dayFrac);
          skyCol += vec3(1.05, 0.38, 0.06) * wideMie * (1.0 - smoothstep(0.0, 0.52, hClamped) * 0.52);
          skyCol += vec3(1.15, 0.48, 0.09) * midMie;

          // Dramatic 360-degree Nordic sculpted stratocumulus sunset clouds with deep blue sky windows
          if (h > 0.003) {
            vec2 cloudUV = dir.xz / (h + 0.16);
            vec2 drift = vec2(uTime * 0.0032, uTime * 0.0012);
            vec2 p1 = cloudUV * 0.40 + drift;
            vec2 p2 = cloudUV * 0.90 - drift * 0.55 + vec2(4.2, -3.1);

            float macro = fbmClouds(p1 * 0.76);
            float billow = ridgedDetail(p2 + vec2(macro * 0.90, -macro * 0.70));
            float rawDensity = macro * 0.64 + billow * 0.36;

            // Dramatic broken stratocumulus decks framing the twilight sky & sunset
            float coverage = smoothstep(0.42, 0.67, rawDensity);
            float cirrus = smoothstep(0.47, 0.70, fbmClouds(cloudUV * vec2(0.24, 0.82) + drift * 0.45)) * 0.32;
            float cloudAlpha = clamp(coverage + cirrus * (1.0 - coverage * 0.62), 0.0, 1.0);

            // Directional self-shadowing toward sun for sculpted 3D backlit cloud bellies & fiery rims
            vec2 sunStep = normalize(sunD.xz + vec2(0.0001)) * 0.18;
            float macroSun = fbmClouds((p1 + sunStep) * 0.76);
            float billowSun = ridgedDetail(p2 + sunStep * 1.45 + vec2(macroSun * 0.90, -macroSun * 0.70));
            float densityTowardSun = macroSun * 0.64 + billowSun * 0.36;

            float edgeDiff = clamp((rawDensity - densityTowardSun) * 5.6 + 0.42, 0.0, 1.0);
            float thinEdge = 1.0 - smoothstep(0.42, 0.67, rawDensity);

            // High-contrast twilight slate-indigo bellies vs vivid coral-crimson mid vs fiery amber-gold rims
            vec3 cloudShadow = mix(vec3(0.052, 0.065, 0.162), vec3(0.22, 0.27, 0.40), dayFrac);
            vec3 cloudMid    = mix(vec3(0.72, 0.21, 0.14), vec3(0.76, 0.56, 0.44), dayFrac);
            vec3 cloudRim    = mix(vec3(1.32, 0.52, 0.10), vec3(1.15, 0.78, 0.40), dayFrac);

            float lowHorizonWarmth = (1.0 - smoothstep(0.03, 0.38, h)) * 0.36;
            float litFactor = clamp(edgeDiff * 0.84 + thinEdge * 0.28 + lowHorizonWarmth * (1.0 - dayFrac * 0.65), 0.0, 1.0);

            vec3 cloudCol = mix(cloudShadow, cloudMid, smoothstep(0.24, 0.60, litFactor));
            cloudCol = mix(cloudCol, cloudRim, smoothstep(0.54, 0.90, litFactor) * 0.95);

            // Fiery backlit silver-lining glow around the solar azimuth
            float silverLining = pow(sunAmt, 8.0) * (0.24 + thinEdge * 0.82) + pow(sunAmt, 36.0) * 0.48;
            cloudCol += vec3(1.24, 0.50, 0.11) * silverLining * mix(0.86, 0.40, dayFrac);

            float horizFade = smoothstep(0.008, 0.14, h);
            float zenithFade = 1.0 - smoothstep(0.72, 0.99, h) * 0.22;
            float finalCloudMask = cloudAlpha * horizFade * zenithFade;

            skyCol = mix(skyCol, cloudCol, finalCloudMask * 0.94);

            // Crisp tight golden solar disc + warm amber corona
            float corona = pow(sunAmt, 220.0) * 0.78;
            float disc = smoothstep(0.99985, 0.99995, sunAmt);
            float discTrans = 1.0 - finalCloudMask * 0.55;
            skyCol += vec3(1.32, 0.62, 0.14) * corona * (1.0 - finalCloudMask * 0.42);
            skyCol += vec3(2.90, 1.62, 0.50) * disc * discTrans;
          }

          // Smooth golden atmospheric horizon band matching evalHorizonExact 1:1 at h=0
          float horizBand = exp(-abs(h) * 20.0);
          vec3 horizBlend = mix(horizon, glowHorizon * 0.90, pow(sunAmt, 2.8) * 0.50);
          skyCol = mix(skyCol, horizBlend, horizBand * 0.28);

          gl_FragColor = vec4(skyCol, 1.0);
        }
      `,
    });

    this.skyMesh = new THREE.Mesh(skyGeo, this.skyMat);
    this.skyMesh.frustumCulled = false;
    this.scene.add(this.skyMesh);

    this.bakePMREMEnvironment();
  }

  private bakePMREMEnvironment(): void {
    if (!this.skyMat || !this.skyUniforms) return;
    this.skyUniforms.uEnvBake.value = 1.0;
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    pmrem.compileEquirectangularShader();
    const envScene = new THREE.Scene();
    envScene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 32, 16), this.skyMat));
    const nextRT = pmrem.fromScene(envScene, 0.03);
    this.skyUniforms.uEnvBake.value = 0.0;
    if (this.envRT) {
      this.envRT.dispose();
    }
    this.envRT = nextRT;
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = this.nightMode ? NIGHT_ENV_INTENSITY : 0.85;
    pmrem.dispose();
  }

  private buildSunGlare(): void {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const grad = ctx.createRadialGradient(size / 2, size / 2, 1, size / 2, size / 2, size / 2);
    grad.addColorStop(0.0, 'rgba(255, 206, 98, 0.85)');
    grad.addColorStop(0.16, 'rgba(255, 142, 38, 0.42)');
    grad.addColorStop(0.45, 'rgba(232, 86, 18, 0.10)');
    grad.addColorStop(1.0, 'rgba(210, 56, 12, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.SpriteMaterial({
      map: tex,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: true,
      opacity: 0.20,
    });
    this.sunGlareSprite = new THREE.Sprite(mat);
    this.sunGlareSprite.scale.set(86, 86, 1);
    this.sunGlareSprite.frustumCulled = false;
    this.scene.add(this.sunGlareSprite);
  }

  // =========================================================================
  // 2. Photorealistic Oulu Estuary Water Shader (Zero Stripes, Distance-LOD FBM, 1:1 Horizon Melt)
  // =========================================================================
  private buildWaterPlane(): void {
    const geo = new THREE.PlaneGeometry(5400, 5400, 1, 1);
    geo.rotateX(-Math.PI / 2);

    this.waterUniforms = {
      uTime: { value: 0 },
      uSunDir: { value: this.sunDir.clone() },
      uSunElev: { value: 7.5 },
      uNight: { value: 0.0 },
      uMoonDir: { value: this.moonDir.clone() },
      uWinter: { value: 0.0 },
      uKeyCol: { value: new THREE.Vector3(1, 0.7, 0.4) },
      uHemiCol: { value: new THREE.Vector3(0.6, 0.5, 0.5) },
    };

    const mat = new THREE.ShaderMaterial({
      uniforms: this.waterUniforms,
      vertexShader: `
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform float uSunElev;
        uniform float uNight;
        uniform vec3 uMoonDir;
        uniform float uWinter;
        uniform vec3 uKeyCol;
        uniform vec3 uHemiCol;
        varying vec3 vWorldPos;

        float hash21(vec2 p) {
          p = fract(p * vec2(127.1, 311.7));
          p += dot(p, p + 34.53);
          return fract(p.x * p.y);
        }

        // Smooth 2D value noise + analytic gradient (isotropic, zero periodic bands)
        vec3 vnoiseGrad(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          vec2 du = 6.0 * f * (1.0 - f);
          float a = hash21(i);
          float b = hash21(i + vec2(1.0, 0.0));
          float c = hash21(i + vec2(0.0, 1.0));
          float d = hash21(i + vec2(1.0, 1.0));
          float k0 = a;
          float k1 = b - a;
          float k2 = c - a;
          float k3 = a - b - c + d;
          float val = k0 + k1 * u.x + k2 * u.y + k3 * u.x * u.y;
          vec2 grad = du * vec2(k1 + k3 * u.y, k2 + k3 * u.x);
          return vec3(val, grad);
        }

        // Exact distance from point p to finite 2D line segment [a, b]
        float distToSegment(vec2 p, vec2 a, vec2 b) {
          vec2 pa = p - a;
          vec2 ba = b - a;
          float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
          return length(pa - ba * h);
        }

        // Exact 1:1 match with skyMat's evalHorizonExact (uses full 3D sunD dot product -> zero seam!)
        vec3 evalHorizonHaze(vec3 dir, vec3 sunD, float dayFrac) {
          vec3 horizon = mix(vec3(0.860, 0.340, 0.115), vec3(0.920, 0.700, 0.440), dayFrac);
          vec3 glowHorizon = mix(vec3(1.08, 0.42, 0.08), vec3(1.04, 0.74, 0.38), dayFrac);
          vec3 hDir = normalize(vec3(dir.x, 0.0, dir.z) + vec3(0.00001, 0.0, 0.0));
          float sunAmtH = max(dot(hDir, sunD), 0.0);
          vec3 col = horizon;
          col += vec3(1.05, 0.38, 0.06) * pow(sunAmtH, 6.5) * mix(0.28, 0.13, dayFrac);
          col += vec3(1.15, 0.48, 0.09) * pow(sunAmtH, 36.0) * mix(0.36, 0.17, dayFrac);
          vec3 horizBlend = mix(horizon, glowHorizon * 0.90, pow(sunAmtH, 2.8) * 0.50);
          return mix(col, horizBlend, 0.28);
        }

        // Night horizon shared 1:1 by sky dome and water: warm sodium light-pollution dome + cool moon side
        vec3 evalNightHorizon(vec3 dir, vec3 moonD) {
          vec3 hDir = normalize(vec3(dir.x, 0.0, dir.z) + vec3(0.00001, 0.0, 0.0));
          vec3 mH = normalize(vec3(moonD.x, 0.0, moonD.z) + vec3(0.00001, 0.0, 0.0));
          float moonH = max(dot(hDir, mH), 0.0);
          vec3 col = vec3(0.064, 0.044, 0.040);
          col += vec3(0.018, 0.024, 0.040) * pow(moonH, 3.0);
          return col;
        }

        // Reflected night sky: indigo gradient, moon glow and city-lit low cloud (matches skyMat night branch)
        vec3 evalReflectedNightSky(vec3 R, vec3 moonD) {
          float h = clamp(R.y, 0.0, 1.0);
          vec3 col = mix(evalNightHorizon(R, moonD), vec3(0.013, 0.019, 0.044), smoothstep(0.0, 0.22, h));
          col = mix(col, vec3(0.0030, 0.0058, 0.019), smoothstep(0.16, 0.70, h));
          float moonAmt = max(dot(R, moonD), 0.0);
          col += vec3(0.030, 0.040, 0.070) * pow(moonAmt, 10.0);
          col += vec3(0.090, 0.105, 0.140) * pow(moonAmt, 160.0);
          return col;
        }

        // Sample reflected golden-hour sky & backlit cloud hues matching skyMat
        vec3 evalReflectedSky(vec3 R, vec3 sunD, float dayFrac, float dist) {
          float h = clamp(R.y, 0.0, 1.0);
          vec3 zenith = mix(vec3(0.020, 0.046, 0.162), vec3(0.092, 0.238, 0.520), dayFrac);
          vec3 midSky = mix(vec3(0.155, 0.128, 0.275), vec3(0.355, 0.480, 0.675), dayFrac);
          vec3 horizon = mix(vec3(0.860, 0.340, 0.115), vec3(0.920, 0.700, 0.440), dayFrac);

          vec3 col = mix(horizon, midSky, smoothstep(0.0, 0.19, h));
          col = mix(col, zenith, smoothstep(0.14, 0.56, h));

          float sunAmt = max(dot(R, sunD), 0.0);
          col += vec3(1.05, 0.38, 0.06) * pow(sunAmt, 6.5) * mix(0.28, 0.13, dayFrac) * (1.0 - smoothstep(0.0, 0.52, h) * 0.52);
          col += vec3(1.15, 0.48, 0.09) * pow(sunAmt, 36.0) * mix(0.36, 0.17, dayFrac);

          // Skip cloud reflection noise in far-horizon haze for high GPU frame rates
          if (dist < 1100.0 && h > 0.01) {
            vec2 cuv = R.xz / (h + 0.17);
            float c1 = vnoiseGrad(cuv * 0.40 + vec2(uTime * 0.003, 0.0)).x;
            float c2 = vnoiseGrad(cuv * 0.90 - vec2(0.0, uTime * 0.002)).x;
            float cloudMask = smoothstep(0.43, 0.66, c1 * 0.64 + c2 * 0.36) * smoothstep(0.01, 0.14, h);
            vec3 cloudTint = mix(vec3(0.055, 0.070, 0.165), vec3(1.22, 0.48, 0.11), pow(sunAmt, 2.0) * 0.84 + 0.12);
            col = mix(col, cloudTint, cloudMask * 0.74 * smoothstep(1100.0, 650.0, dist));
          }

          return col;
        }

        // Winter: the estuary is frozen solid under wind-packed snow, with bare blue ice patches,
        // pressure ridges and (at night) warm lamp pools along the Torinranta quay.
        vec3 frozenEstuary(vec2 p, float dist, vec3 V, vec3 L, bool night, float dayFrac, vec3 horizonCol) {
          float lod = smoothstep(900.0, 60.0, dist);
          float big = vnoiseGrad(p * 0.011).x * 0.6 + vnoiseGrad(p * 0.027 + 13.0).x * 0.4;
          float mid = vnoiseGrad(p * 0.09 + 5.0).x;
          float fine = vnoiseGrad(p * 0.55 - 3.0).x;
          float drift = vnoiseGrad(vec2(p.x * 0.05 + p.y * 0.02, p.y * 0.012)).x;
          float bare = smoothstep(0.55, 0.70, big * 0.75 + mid * 0.25 + (drift - 0.5) * 0.3);
          float ridge = 1.0 - smoothstep(0.0, 0.035, abs(vnoiseGrad(p * 0.035 + 41.0).x - 0.5));
          vec3 snowAlb = vec3(0.80, 0.835, 0.89) * (0.93 + 0.07 * mix(0.5, fine, lod));
          vec3 iceAlb = vec3(0.20, 0.27, 0.33);
          vec3 alb = mix(snowAlb, iceAlb, bare * 0.85);
          alb *= 1.0 - ridge * 0.14 * lod; // wind-blown pressure ridges throw thin blue shadows
          alb *= 0.94 + 0.06 * drift;  // long drift streaks
          vec3 Nn = normalize(vec3((mid - 0.5) * 0.06 * lod, 1.0, (fine - 0.5) * 0.06 * lod));
          float ndl = max(dot(Nn, L), 0.0);
          // Lambert like the lit snow on land: key light + sky fill (+ a little blue sky bounce).
          // Sky-dome fill (what the environment map gives the snow on land): cool blue by day.
          vec3 skyFill = night ? vec3(0.03, 0.04, 0.07) : mix(vec3(0.62, 0.66, 0.92), vec3(0.70, 0.82, 1.05), dayFrac);
          vec3 col = alb * (uKeyCol * ndl + uHemiCol + skyFill) * (night ? 0.3183 : 0.48);
          // Bare ice keeps a soft sky reflection.
          float NdotV = max(dot(Nn, V), 0.0);
          float fres = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);
          vec3 R = reflect(-V, Nn);
          R.y = max(R.y, 0.002);
          vec3 skyRefl = night ? evalReflectedNightSky(R, L) : evalReflectedSky(R, L, dayFrac, dist);
          col = mix(col, skyRefl, fres * (0.15 + 0.55 * bare));
          vec3 H = normalize(L + V);
          col += uKeyCol * pow(max(dot(Nn, H), 0.0), 90.0) * 0.05 * bare;
          if (night) {
            float dQuay = distToSegment(p, vec2(-426.0, 114.0), vec2(-208.0, -228.0));
            col += vec3(1.0, 0.55, 0.22) * 0.05 * (1.0 - smoothstep(4.0, 40.0, dQuay)) * (0.6 + 0.4 * (1.0 - bare));
          }
          return col;
        }

        void main() {
          vec2 p = vWorldPos.xz;
          float t = uTime;
          float dayFrac = clamp((uSunElev - 1.5) / 22.5, 0.0, 1.0);
          vec3 toCam = cameraPosition - vWorldPos;
          float dist = length(toCam);
          vec3 V = toCam / max(dist, 0.001);
          bool night = uNight > 0.5;
          vec3 L = night ? normalize(uMoonDir) : normalize(uSunDir);
          vec3 viewDir = -V;
          vec3 horizonCol = night ? evalNightHorizon(viewDir, L) : evalHorizonHaze(viewDir, L, dayFrac);

          // Fast early-out for far horizon water pixels (zero wasted FBM ALU on 5400m outer skirt!)
          if (dist > 1950.0) {
            gl_FragColor = vec4(horizonCol, 1.0);
            return;
          }

          // Distance-LOD rotated non-periodic FBM analytic-gradient wave octaves (fast & zero stripes!)
          vec2 grad = vec2(0.0);
          bool frozen = uWinter > 0.5;
          if (dist < 720.0 && !frozen) {
            float attBroad = smoothstep(720.0, 90.0, dist);
            mat2 r1 = mat2(0.84, -0.54, 0.54, 0.84);
            vec2 p1 = r1 * (p * 0.052) + vec2(t * 0.09, -t * 0.06);
            vec3 n1 = vnoiseGrad(p1);
            grad += (n1.yz * r1) * 0.036 * attBroad;

            if (dist < 450.0) {
              float attMid = smoothstep(450.0, 40.0, dist);
              mat2 r2 = mat2(-0.36, 0.93, -0.93, -0.36);
              vec2 p2 = r2 * (p * 0.140) + vec2(-t * 0.18, t * 0.14) + n1.yz * 0.42;
              grad += (vnoiseGrad(p2).yz * r2) * 0.038 * attMid;

              if (dist < 260.0) {
                float attShort = smoothstep(260.0, 24.0, dist);
                mat2 r3 = mat2(0.62, 0.78, -0.78, 0.62);
                vec2 p3 = r3 * (p * 0.36) + vec2(t * 0.34, t * 0.22);
                grad += (vnoiseGrad(p3).yz * r3) * 0.030 * attShort;

                if (dist < 130.0) {
                  float attFine = smoothstep(130.0, 14.0, dist);
                  mat2 r4 = mat2(-0.88, -0.47, 0.47, -0.88);
                  vec2 p4 = r4 * (p * 0.92) + vec2(-t * 0.48, t * 0.36);
                  grad += (vnoiseGrad(p4).yz * r4) * 0.022 * attFine;
                }
              }
            }
          }

          vec3 N = normalize(vec3(-grad.x, 1.0, -grad.y));

          // Strictly clamped Oulu estuary coastal shallows (finite Torinranta quay segment + island shores only!)
          vec3 deepWater    = night ? vec3(0.0025, 0.0045, 0.009) : mix(vec3(0.012, 0.028, 0.062), vec3(0.032, 0.095, 0.170), dayFrac);
          float quayLampGlint = 0.0;
          vec3 waterBody = deepWater;
          if (dist < 950.0) {
            float dQuay = distToSegment(p, vec2(-426.0, 114.0), vec2(-208.0, -228.0));
            float dVanmanni = length(p - vec2(-405.0, -200.0));
            float dPikisaari = length(p - vec2(-600.0, -290.0));
            float dLinnansaari = length(p - vec2(-160.0, -460.0));
            float shoreNear = max(
              1.0 - smoothstep(4.0, 36.0, dQuay),
              max(
                1.0 - smoothstep(46.0, 110.0, dVanmanni),
                max(1.0 - smoothstep(80.0, 175.0, dPikisaari), 1.0 - smoothstep(32.0, 80.0, dLinnansaari))
              )
            );
            vec3 shallowWater = night ? vec3(0.006, 0.008, 0.010) : mix(vec3(0.026, 0.048, 0.062), vec3(0.056, 0.130, 0.148), dayFrac);
            if (night && dQuay < 120.0) {
              // Mirror-streak reflections of the Torinranta quay street lamps (one virtual lamp every ~22 m)
              vec2 qa = vec2(-426.0, 114.0);
              vec2 qb = vec2(-208.0, -228.0);
              float qLen = length(qb - qa);
              float tq = clamp(dot(p - qa, qb - qa) / (qLen * qLen), 0.0, 1.0);
              float tLamp = clamp(floor(tq * qLen / 22.0 + 0.5) * 22.0 / qLen, 0.0, 1.0);
              vec2 lampXZ = mix(qa, qb, tLamp);
              quayLampGlint = 1.0 - smoothstep(12.0, 120.0, dQuay);
              vec3 Lq = normalize(vec3(lampXZ.x - p.x, 6.5, lampXZ.y - p.y));
              quayLampGlint *= 1.0 / (1.0 + length(lampXZ - p) * 0.02);
              vec3 Hq = normalize(Lq + normalize(cameraPosition - vWorldPos));
              vec3 Nq = normalize(vec3(-grad.x, 1.0, -grad.y));
              float nh = max(dot(Nq, Hq), 0.0);
              quayLampGlint *= pow(nh, 260.0) * 1.3 + pow(nh, 46.0) * 0.08;
            }
            waterBody = mix(deepWater, shallowWater, clamp(shoreNear * 0.42, 0.0, 1.0));
          }

          // Realistic Schlick Fresnel reflection of sunset sky & clouds
          float NdotV = max(dot(N, V), 0.0);
          float fresnel = 0.028 + 0.972 * pow(1.0 - NdotV, 4.6);
          vec3 R = reflect(-V, N);
          R.y = max(R.y, 0.002);
          vec3 skyRefl = night ? evalReflectedNightSky(R, L) : evalReflectedSky(R, L, dayFrac, dist);

          vec3 col = mix(waterBody, skyRefl, clamp(fresnel * 0.90 + 0.06, 0.0, 1.0));

          // Shimmering golden-amber sun glitter path across the Oulujoki estuary (concept_05)
          vec3 H = normalize(L + V);
          float NdotH = max(dot(N, H), 0.0);
          float glitterTight = pow(NdotH, 480.0) * 2.4;
          float glitterMid   = pow(NdotH, 76.0) * 0.50;
          float glitterBroad = pow(NdotH, 18.0) * 0.11;
          vec3 sunTint = night ? vec3(0.20, 0.23, 0.28) : mix(vec3(1.20, 0.54, 0.12), vec3(1.12, 0.82, 0.42), dayFrac);
          col += sunTint * (glitterTight + glitterMid + glitterBroad) * smoothstep(0.0, 0.25, L.y + 0.12);
          col += vec3(1.25, 0.62, 0.22) * quayLampGlint;

          if (frozen) {
            col = frozenEstuary(p, dist, V, L, night, dayFrac, horizonCol);
          }

          // Seamless directional horizon melt matching skyMat 1:1 (zero seam at any camera height!)
          float fogFactor = 1.0 - exp(-pow(dist * 0.00024, 2.0));
          float edgeMelt = smoothstep(780.0, 1920.0, dist);
          float blendAmt = clamp(max(fogFactor, edgeMelt), 0.0, 1.0);
          col = mix(col, horizonCol, blendAmt);

          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });

    this.waterMesh = new THREE.Mesh(geo, mat);
    this.waterMesh.position.y = 0.0;
    this.waterMesh.frustumCulled = false;
    this.scene.add(this.waterMesh);
  }

  setSunElevationDeg(deg: number, immediateEnvRebake = false): void {
    this.sunElevationDeg = THREE.MathUtils.clamp(deg, 1.5, 24.0);
    const elevRad = THREE.MathUtils.degToRad(this.sunElevationDeg);
    const cosE = Math.cos(elevRad);
    this.sunDir
      .set(
        Math.cos(this.sunAzimuthRad) * cosE,
        Math.sin(elevRad),
        Math.sin(this.sunAzimuthRad) * cosE
      )
      .normalize();

    const dayFrac = THREE.MathUtils.clamp((this.sunElevationDeg - 1.5) / 22.5, 0, 1);

    if (this.skyUniforms) {
      this.skyUniforms.uSunDir.value.copy(this.sunDir);
      this.skyUniforms.uSunElev.value = this.sunElevationDeg;
    }
    if (this.waterUniforms) {
      this.waterUniforms.uSunDir.value.copy(this.sunDir);
      this.waterUniforms.uSunElev.value = this.sunElevationDeg;
    }
    if (this.sunGlareSprite) {
      this.sunGlareSprite.position.copy(this.camera.position).addScaledVector(this.sunDir, 1950);
      (this.sunGlareSprite.material as THREE.SpriteMaterial).opacity = THREE.MathUtils.lerp(0.20, 0.08, dayFrac);
    }

    // Smoothly shift key light, sky hemisphere fill, environment intensity, and warm golden fog
    this.sunLight.color.setRGB(
      1.0,
      THREE.MathUtils.lerp(0.56, 0.88, dayFrac),
      THREE.MathUtils.lerp(0.26, 0.72, dayFrac)
    );
    this.sunLight.intensity = THREE.MathUtils.lerp(2.45, 3.65, dayFrac);
    this.hemiLight.color.setRGB(
      THREE.MathUtils.lerp(0.95, 0.82, dayFrac),
      THREE.MathUtils.lerp(0.62, 0.86, dayFrac),
      THREE.MathUtils.lerp(0.46, 0.96, dayFrac)
    );
    this.hemiLight.groundColor.setRGB(
      THREE.MathUtils.lerp(0.045, 0.085, dayFrac),
      THREE.MathUtils.lerp(0.052, 0.095, dayFrac),
      THREE.MathUtils.lerp(0.075, 0.120, dayFrac)
    );
    this.hemiLight.intensity = THREE.MathUtils.lerp(0.66, 1.08, dayFrac);
    this.scene.environmentIntensity = THREE.MathUtils.lerp(0.74, 1.02, dayFrac);

    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.setRGB(
        THREE.MathUtils.lerp(0.54, 0.72, dayFrac),
        THREE.MathUtils.lerp(0.28, 0.58, dayFrac),
        THREE.MathUtils.lerp(0.20, 0.48, dayFrac)
      );
    }

    // Modulate warm interior window lights (refined & tasteful, never neon orange or white blowout)
    const duskBoost = THREE.MathUtils.lerp(1.25, 0.12, dayFrac);
    for (const item of this.windowEmissiveMats) {
      item.mat.emissiveIntensity = Math.min(0.48, item.baseIntensity * duskBoost);
    }
    if (this.lampGlowMat) {
      this.lampGlowMat.emissiveIntensity = THREE.MathUtils.lerp(2.8, 0.45, dayFrac);
    }

    this.applyTimeOfDayOverrides();
    this.applyWeatherOverrides();

    // Re-bake PMREM immediately when requested (debug hook) or debounced after slider settles
    if (immediateEnvRebake) {
      if (this.pmremRebakeTimer !== null) {
        window.clearTimeout(this.pmremRebakeTimer);
        this.pmremRebakeTimer = null;
      }
      this.bakePMREMEnvironment();
    } else if (this.envRT) {
      if (this.pmremRebakeTimer !== null) {
        window.clearTimeout(this.pmremRebakeTimer);
      }
      this.pmremRebakeTimer = window.setTimeout(() => {
        this.pmremRebakeTimer = null;
        this.bakePMREMEnvironment();
      }, 220);
    }
  }

  getSunElevationDeg(): number {
    return this.sunElevationDeg;
  }

  isNight(): boolean {
    return this.nightMode;
  }

  /** Switch between the golden-hour sunset and the moon-lit night scene (re-bakes the environment map). */
  setNightMode(night: boolean): void {
    if (night === this.nightMode) return;
    this.nightMode = night;
    if (this.skyUniforms) this.skyUniforms.uNight.value = night ? 1 : 0;
    if (this.waterUniforms) this.waterUniforms.uNight.value = night ? 1 : 0;
    this.setSunElevationDeg(this.sunElevationDeg, true);
  }

  isWinter(): boolean {
    return this.winterMode;
  }

  /** Switch the winter preset (snow cover, snowfall, frozen estuary). Uniform-only: no shader recompiles. */
  setWinterMode(winter: boolean): void {
    if (winter === this.winterMode) return;
    this.winterMode = winter;
    this.snowUniforms.uSnow.value = winter ? 1 : 0;
    if (this.waterUniforms) this.waterUniforms.uWinter.value = winter ? 1 : 0;
    this.snowfall.setVisible(winter);
    this.setSunElevationDeg(this.sunElevationDeg, false);
  }

  /** Winter look on top of the time of day: snow bounce light from below, flake tint, ice lighting. */
  private applyWeatherOverrides(): void {
    const night = this.nightMode;
    this.snowUniforms.uSnowNight.value = night ? 1 : 0;
    if (this.waterUniforms) {
      const k = this.sunLight.color;
      const ki = this.sunLight.intensity;
      this.waterUniforms.uKeyCol.value.set(k.r * ki, k.g * ki, k.b * ki);
      const h = this.hemiLight.color;
      const hi = this.hemiLight.intensity * 1.25;
      this.waterUniforms.uHemiCol.value.set(h.r * hi, h.g * hi, h.b * hi);
    }
    if (!this.winterMode) return;
    // Fresh snow throws light back up under cars, eaves and trees.
    if (night) this.hemiLight.groundColor.setRGB(0.05, 0.052, 0.07);
    else this.hemiLight.groundColor.setRGB(0.30, 0.29, 0.33);
    this.snowfall.setColor(night ? new THREE.Color(0.30, 0.33, 0.42) : new THREE.Color(0.86, 0.82, 0.84));
  }

  /** Direction toward the current shadow-casting key light (sun by day, moon at night). */
  private get keyLightDir(): THREE.Vector3 {
    return this.nightMode ? this.moonDir : this.sunDir;
  }

  /** Night look: cool moonlight key, deep blue ambient, lit windows & lamps, stronger bloom. */
  private applyTimeOfDayOverrides(): void {
    const night = this.nightMode;
    if (this.sunGlareSprite) this.sunGlareSprite.visible = !night;
    if (this.playerHeadLight) this.playerHeadLight.visible = !night;
    for (const mat of this.headlightMats) mat.emissiveIntensity = night ? 7.0 : 2.6;
    this.bloomPass.strength = night ? 0.38 : 0.22;
    this.bloomPass.radius = night ? 0.52 : 0.38;
    this.bloomPass.threshold = night ? 0.98 : 1.05;
    this.renderer.toneMappingExposure = night ? 1.12 : 1.04;
    if (!night) return;

    this.sunLight.color.setRGB(0.56, 0.66, 0.96);
    this.sunLight.intensity = 0.42;
    this.hemiLight.color.setRGB(0.18, 0.22, 0.36);
    this.hemiLight.groundColor.setRGB(0.030, 0.024, 0.020);
    this.hemiLight.intensity = 0.42;
    this.scene.environmentIntensity = NIGHT_ENV_INTENSITY;
    if (this.scene.fog instanceof THREE.FogExp2) {
      this.scene.fog.color.setRGB(0.046, 0.036, 0.036);
    }
    for (const item of this.windowEmissiveMats) {
      item.mat.emissiveIntensity = Math.min(0.95, item.baseIntensity * 2.9);
    }
    if (this.lampGlowMat) {
      this.lampGlowMat.emissiveIntensity = 5.5;
    }
  }

  // =========================================================================
  // 3. High-Res (1024x1024) Procedural PBR Material Atlas Generators
  // =========================================================================
  private getNoiseTile256(): HTMLCanvasElement {
    if (this.noiseCanvas256) return this.noiseCanvas256;
    const size = 256;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const rng = makeRng(911007);
    for (let i = 0; i < size * size; i++) {
      const v = Math.floor(rng() * 255);
      data[i * 4] = v;
      data[i * 4 + 1] = v;
      data[i * 4 + 2] = v;
      data[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    this.noiseCanvas256 = c;
    return c;
  }

  private overlayNoise(ctx: CanvasRenderingContext2D, size: number, alpha: number, scale = 1.0): void {
    const pat = ctx.createPattern(this.getNoiseTile256(), 'repeat');
    if (!pat) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    if (scale !== 1.0) ctx.scale(scale, scale);
    ctx.fillStyle = pat;
    ctx.fillRect(0, 0, size / scale, size / scale);
    ctx.restore();
  }

  private makeCanvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    return [c, c.getContext('2d')!];
  }

  private wrapTex(
    canvas: HTMLCanvasElement,
    isColor: boolean,
    repeatX = 1,
    repeatY = 1
  ): THREE.CanvasTexture {
    const tex = new THREE.CanvasTexture(canvas);
    tex.flipY = false; // Blender glTF exports v -> 1-v, so flipY=false keeps canvas top at Blender top
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(repeatX, repeatY);
    tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.anisotropy = this.maxAnisotropy;
    return tex;
  }

  /**
   * Fast toroidal Sobel heightmap -> tangent-space normal map converter.
   * Matches flipY = false glTF UV convention (+u right, +v down in canvas).
   */
  private heightCanvasToNormalTex(
    heightCanvas: HTMLCanvasElement,
    strength: number,
    repeatX = 1,
    repeatY = 1
  ): THREE.CanvasTexture {
    const w = heightCanvas.width;
    const h = heightCanvas.height;
    const hCtx = heightCanvas.getContext('2d')!;
    const src = hCtx.getImageData(0, 0, w, h).data;

    const [outC, outCtx] = this.makeCanvas(w);
    const dstImg = outCtx.createImageData(w, h);
    const dst = dstImg.data;
    const scale = strength / 255.0;

    for (let y = 0; y < h; y++) {
      const ym = ((y - 1 + h) % h) * w;
      const yc = y * w;
      const yp = ((y + 1) % h) * w;
      for (let x = 0; x < w; x++) {
        const xm = (x - 1 + w) % w;
        const xp = (x + 1) % w;

        const tl = src[(ym + xm) << 2];
        const tc = src[(ym + x) << 2];
        const tr = src[(ym + xp) << 2];
        const ml = src[(yc + xm) << 2];
        const mr = src[(yc + xp) << 2];
        const bl = src[(yp + xm) << 2];
        const bc = src[(yp + x) << 2];
        const br = src[(yp + xp) << 2];

        const dx = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * scale;
        const dy = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * scale;
        const invLen = 1.0 / Math.sqrt(dx * dx + dy * dy + 1.0);

        const idx = (yc + x) << 2;
        dst[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
        dst[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
        dst[idx + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
        dst[idx + 3] = 255;
      }
    }
    outCtx.putImageData(dstImg, 0, 0);
    return this.wrapTex(outC, false, repeatX, repeatY);
  }

  // 3.1 Mat_Asphalt: Coarse Nordic granite asphalt with micro-sparkle facets & golden-hour grazing sheen
  private createAsphaltPBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(101);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    // Rich realistic Nordic charcoal-granite base (not pitch-black in shadow, catches sunset sheen)
    a.fillStyle = '#33373f';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#7e7e7e';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#a4a4a4'; // ~0.64 satin-matte granite base
    r.fillRect(0, 0, size, size);

    // Subtle organic tonal aggregate clouds
    this.overlayNoise(a, size, 0.11, 1.0);
    this.overlayNoise(a, size, 0.08, 0.5);
    this.overlayNoise(h, size, 0.24, 0.5);
    this.overlayNoise(h, size, 0.20, 1.0);
    this.overlayNoise(r, size, 0.14, 1.0);
    this.overlayNoise(r, size, 0.10, 0.5);

    // Organic tire-polished wheel tracks (gradual satin transition ~0.46 vs ~0.66 shoulder, never plastic rails)
    const laneBands = [0.24, 0.35, 0.65, 0.76];
    for (const u of laneBands) {
      const cx = u * size;
      const w = size * 0.14;
      const gAlb = a.createLinearGradient(cx - w, 0, cx + w, 0);
      gAlb.addColorStop(0, 'rgba(20, 22, 26, 0)');
      gAlb.addColorStop(0.5, 'rgba(20, 22, 26, 0.14)');
      gAlb.addColorStop(1, 'rgba(20, 22, 26, 0)');
      a.fillStyle = gAlb;
      a.fillRect(cx - w, 0, w * 2, size);

      const gRgh = r.createLinearGradient(cx - w, 0, cx + w, 0);
      gRgh.addColorStop(0, 'rgba(116, 116, 116, 0)');
      gRgh.addColorStop(0.5, 'rgba(116, 116, 116, 0.55)');
      gRgh.addColorStop(1, 'rgba(116, 116, 116, 0)');
      r.fillStyle = gRgh;
      r.fillRect(cx - w, 0, w * 2, size);
    }

    // Fine dense Nordic granite aggregate chips & polished micro-quartz facets (crisp up close & golden grazing sheen!)
    for (let i = 0; i < 28000; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const rad = 0.8 + rng() * 1.1;
      const pick = rng();
      if (pick < 0.22) {
        // Fine polished quartz/mica mineral glint
        a.fillStyle = 'rgba(138, 134, 130, 0.34)';
        h.fillStyle = 'rgba(176, 176, 176, 0.32)';
        r.fillStyle = 'rgba(76, 76, 76, 0.50)'; // micro-specular sparkle facet!
      } else if (pick < 0.64) {
        // Fine dark basalt stone chip
        a.fillStyle = 'rgba(24, 26, 32, 0.42)';
        h.fillStyle = 'rgba(92, 92, 92, 0.30)';
        r.fillStyle = 'rgba(155, 155, 155, 0.32)';
      } else {
        // Nordic warm grey-pink feldspar chip
        a.fillStyle = 'rgba(96, 90, 86, 0.32)';
        h.fillStyle = 'rgba(156, 156, 156, 0.28)';
        r.fillStyle = 'rgba(122, 122, 122, 0.32)';
      }
      a.fillRect(x, y, rad, rad);
      h.fillRect(x, y, rad, rad);
      r.fillRect(x, y, rad, rad);
    }

    return {
      map: this.wrapTex(cAlb, true, 1, 1),
      normalMap: this.heightCanvasToNormalTex(cHgt, 0.95, 1, 1),
      roughnessMap: this.wrapTex(cRgh, false, 1, 1),
    };
  }

  // 3.2 Architectural City Facade PBR Atlases (1024x1024: Albedo + Normal + Roughness + Emissive)
  private createFacadePBR(
    baseHex: string,
    trimHex: string,
    plinthHex: string,
    seed: number,
    isModernGlass: boolean
  ): PBRMapSet {
    const size = 1024;
    const rng = makeRng(seed * 4099 + 17);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);
    const [cEm, e] = this.makeCanvas(size);

    e.fillStyle = '#000000';
    e.fillRect(0, 0, size, size);

    if (isModernGlass) {
      // Sleek Nordic blue-grey reflective glass & brushed aluminum curtain wall (zero pitch-black orange checkerboard)
      a.fillStyle = '#4c5e70';
      a.fillRect(0, 0, size, size);
      h.fillStyle = '#a0a0a0';
      h.fillRect(0, 0, size, size);
      r.fillStyle = '#444444';
      r.fillRect(0, 0, size, size);

      const cols = 6;
      const rows = 4;
      const cw = size / cols;
      const rh = size / rows;

      for (let row = 0; row < rows; row++) {
        const y0 = row * rh;
        // Architectural brushed-aluminum & pale-slate spandrel band between floors
        a.fillStyle = '#6c7782';
        a.fillRect(0, y0, size, 38);
        a.fillStyle = '#535e69';
        a.fillRect(0, y0 + 34, size, 6);
        h.fillStyle = '#dcdcdc';
        h.fillRect(0, y0, size, 38);
        r.fillStyle = '#767676';
        r.fillRect(0, y0, size, 38);

        for (let col = 0; col < cols; col++) {
          const x0 = col * cw;
          const px = x0 + 9;
          const py = y0 + 42;
          const pw = cw - 18;
          const ph = rh - 48;

          const lit = rng() < 0.16;
          // Reflective Nordic blue-grey sky-tinted architectural curtain glass
          const gGlass = a.createLinearGradient(px, py, px, py + ph);
          if (lit) {
            gGlass.addColorStop(0, '#5a6e82');
            gGlass.addColorStop(0.45, '#8e8474');
            gGlass.addColorStop(1, '#5d5c58');
          } else {
            gGlass.addColorStop(0, '#3a4f66');
            gGlass.addColorStop(0.52, '#4f6780');
            gGlass.addColorStop(1, '#314255');
          }
          a.fillStyle = gGlass;
          a.fillRect(px, py, pw, ph);

          // Subtle interior architectural venetian-blind/ceiling bands so glass has depth
          a.fillStyle = 'rgba(220, 232, 245, 0.08)';
          a.fillRect(px, py, pw, ph * 0.24);

          h.fillStyle = '#505050';
          h.fillRect(px, py, pw, ph);
          r.fillStyle = '#1c1c1c'; // glossy sky-reflective glass (~0.11 roughness)
          r.fillRect(px, py, pw, ph);

          // Soft, refined warm-cream office glow (never neon orange blocks)
          if (lit) {
            const warm = rng() < 0.5 ? '#edd19a' : '#dfbe82';
            const eg = e.createLinearGradient(px, py, px, py + ph);
            eg.addColorStop(0, '#6a583c');
            eg.addColorStop(0.35, warm);
            eg.addColorStop(0.75, '#b8945c');
            eg.addColorStop(1, '#3c2e1c');
            e.fillStyle = eg;
            e.fillRect(px + 4, py + 6, pw - 8, ph - 10);
          }

          // Crisp brushed silver-aluminum curtain-wall mullions
          a.fillStyle = '#8b959e';
          a.fillRect(x0, y0, 9, rh);
          a.fillRect(px + pw * 0.5 - 2, py, 4, ph);
          a.fillRect(px, py + ph * 0.28, pw, 4);
          h.fillStyle = '#e8e8e8';
          h.fillRect(x0, y0, 9, rh);
          h.fillRect(px + pw * 0.5 - 2, py, 4, ph);
          h.fillRect(px, py + ph * 0.28, pw, 4);
          e.fillStyle = '#000000';
          e.fillRect(px + pw * 0.5 - 3, py, 6, ph);
          e.fillRect(px, py + ph * 0.28 - 1, pw, 6);
        }
      }
      this.overlayNoise(a, size, 0.03, 1.0);
    } else {
      // Classic Nordic urban masonry/plaster facade (4 floors per 12m tile)
      a.fillStyle = baseHex;
      a.fillRect(0, 0, size, size);
      h.fillStyle = '#a8a8a8';
      h.fillRect(0, 0, size, size);
      r.fillStyle = '#cfcfcf'; // ~0.81 plaster roughness
      r.fillRect(0, 0, size, size);

      // Fine masonry/stucco grain (gentle, never noisy)
      this.overlayNoise(a, size, 0.05, 1.0);
      this.overlayNoise(h, size, 0.08, 1.0);
      this.overlayNoise(r, size, 0.06, 1.0);

      // Subtle vertical pilasters / masonry bays
      const cols = 4;
      const cw = size / cols;
      for (let col = 0; col < cols; col++) {
        a.fillStyle = 'rgba(255, 248, 232, 0.06)';
        a.fillRect(col * cw, 0, 16, size);
        h.fillStyle = 'rgba(210, 210, 210, 0.22)';
        h.fillRect(col * cw, 0, 16, size);
      }

      // Ground-floor dark recessed stone storefront band (bottom quarter = v: 0..0.25)
      const gfY = 768;
      a.fillStyle = plinthHex;
      a.fillRect(0, gfY, size, 256);
      this.overlayNoise(a, size, 0.06, 1.0);
      h.fillStyle = '#bcbcbc';
      h.fillRect(0, gfY, size, 256);
      r.fillStyle = '#bdbdbd';
      r.fillRect(0, gfY, size, 256);

      // Rusticated ashlar stone block joints on ground floor
      a.strokeStyle = 'rgba(20, 18, 16, 0.30)';
      h.strokeStyle = '#5a5a5a';
      a.lineWidth = 2;
      h.lineWidth = 3;
      for (let ry = gfY + 32; ry < size; ry += 32) {
        a.beginPath();
        a.moveTo(0, ry);
        a.lineTo(size, ry);
        a.stroke();
        h.beginPath();
        h.moveTo(0, ry);
        h.lineTo(size, ry);
        h.stroke();
      }

      // Projecting stone cornice bands between floors
      const floorTops = [0, 256, 512, 768];
      for (let fi = 0; fi < floorTops.length; fi++) {
        const fy = floorTops[fi];
        const bandH = fi === 3 ? 22 : 14;
        a.fillStyle = trimHex;
        a.fillRect(0, fy, size, bandH);
        a.fillStyle = 'rgba(20, 16, 14, 0.24)';
        a.fillRect(0, fy + bandH, size, 7); // under-cornice shadow
        h.fillStyle = '#e8e8e8';
        h.fillRect(0, fy, size, bandH);
        h.fillStyle = '#6e6e6e';
        h.fillRect(0, fy + bandH, size, 6);
      }

      // Windows: ~25% warm amber lit rooms, ~75% dark sky-reflecting glass
      for (let row = 0; row < 4; row++) {
        const isGround = row === 3;
        for (let col = 0; col < cols; col++) {
          const wx = col * cw + (isGround ? 38 : 58);
          const wy = row * 256 + (isGround ? 44 : 52);
          const ww = isGround ? cw - 76 : cw - 116;
          const wh = isGround ? 186 : 148;

          const lit = rng() < (isGround ? 0.28 : 0.24);

          // Moulded stone surround, lintel & sill
          a.fillStyle = isGround ? '#4a4642' : trimHex;
          a.fillRect(wx - 12, wy - 16, ww + 24, 16); // lintel
          a.fillRect(wx - 10, wy + wh, ww + 20, 12); // sill
          a.fillStyle = isGround ? 'rgba(26, 24, 22, 0.55)' : 'rgba(255, 250, 240, 0.22)';
          a.fillRect(wx - 8, wy, ww + 16, wh);

          h.fillStyle = '#e2e2e2';
          h.fillRect(wx - 12, wy - 16, ww + 24, 16);
          h.fillRect(wx - 10, wy + wh, ww + 20, 12);
          h.fillStyle = '#c8c8c8';
          h.fillRect(wx - 8, wy, ww + 16, wh);

          // Deep recessed window aperture
          h.fillStyle = '#242424';
          h.fillRect(wx, wy, ww, wh);
          r.fillStyle = '#141414'; // glossy reflective glass!
          r.fillRect(wx, wy, ww, wh);

          // Glass interior tone (mostly cool slate/navy reflecting golden sky, warm cream-amber when lit)
          const gWin = a.createLinearGradient(wx, wy, wx, wy + wh);
          if (lit) {
            gWin.addColorStop(0, '#c8a062');
            gWin.addColorStop(0.55, '#a47842');
            gWin.addColorStop(1, '#4c3822');
          } else {
            gWin.addColorStop(0, '#1e2c3d');
            gWin.addColorStop(0.5, '#2b3d52');
            gWin.addColorStop(1, '#16212e');
          }
          a.fillStyle = gWin;
          a.fillRect(wx, wy, ww, wh);

          // Subtle top reveal shadow inside opening
          a.fillStyle = 'rgba(6, 8, 12, 0.36)';
          a.fillRect(wx, wy, ww, 10);

          if (lit) {
            const warmHex = isGround
              ? '#e4ba76'
              : rng() < 0.5
                ? '#e6bd78'
                : rng() < 0.85
                  ? '#d4a460'
                  : '#eed094';
            const eg = e.createLinearGradient(wx, wy, wx, wy + wh);
            eg.addColorStop(0, '#785a32');
            eg.addColorStop(0.32, warmHex);
            eg.addColorStop(0.75, warmHex);
            eg.addColorStop(1, '#4a3118');
            e.fillStyle = eg;
            e.fillRect(wx + 4, wy + 8, ww - 8, wh - 12);
          }

          // Crisp Nordic multi-pane wooden mullions (cream/white exterior frames)
          a.fillStyle = isGround ? '#2b2d32' : '#e8e2d4';
          h.fillStyle = '#b4b4b4';
          r.fillStyle = '#a8a8a8';
          const bar = isGround ? 6 : 5;
          // Outer sash frame
          a.strokeStyle = isGround ? '#2b2d32' : '#e8e2d4';
          a.lineWidth = bar;
          a.strokeRect(wx + bar * 0.5, wy + bar * 0.5, ww - bar, wh - bar);
          // Vertical center mullion
          a.fillRect(wx + ww * 0.5 - bar * 0.5, wy, bar, wh);
          h.fillRect(wx + ww * 0.5 - bar * 0.5, wy, bar, wh);
          r.fillRect(wx + ww * 0.5 - bar * 0.5, wy, bar, wh);
          // Upper transom bar
          const transomY = wy + wh * (isGround ? 0.28 : 0.34);
          a.fillRect(wx, transomY, ww, bar);
          h.fillRect(wx, transomY, ww, bar);
          r.fillRect(wx, transomY, ww, bar);
          if (!isGround) {
            // Lower pane bar
            a.fillRect(wx, wy + wh * 0.67, ww, 3);
          }

          // Mask mullions out of emissiveMap so glowing panes look ultra crisp
          e.fillStyle = '#000000';
          e.fillRect(wx + ww * 0.5 - bar * 0.5 - 1, wy, bar + 2, wh);
          e.fillRect(wx, transomY - 1, ww, bar + 2);
          if (!isGround) {
            e.fillRect(wx, wy + wh * 0.67 - 1, ww, 5);
          }
        }
      }
    }

    return {
      map: this.wrapTex(cAlb, true, 1, 1),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.5, 1, 1),
      roughnessMap: this.wrapTex(cRgh, false, 1, 1),
      emissiveMap: this.wrapTex(cEm, true, 1, 1),
    };
  }

  // 3.3 Mat_MarketHallRed: Authentic 25x8cm Finnish Neo-Gothic red clay brick + crisp light lime mortar
  private createBrickPBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(202);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    // Crisp light cream-grey Finnish lime mortar joints (matches markethall_gable.jpg & concept_06)
    a.fillStyle = '#cfc4b0';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#383838'; // recessed mortar
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#ededeb'; // matte mortar
    r.fillRect(0, 0, size, size);

    // On Kauppahalli uv_tile_m = 3.5m: 14 cols -> 25cm wide, 42 rows -> 8.3cm tall (true 3:1 masonry!)
    const rows = 42;
    const cols = 14;
    const rh = size / rows;
    const cw = size / cols;
    const gap = 3.2;

    for (let row = 0; row < rows; row++) {
      const offset = (row % 2) * (cw * 0.5);
      for (let col = -1; col <= cols; col++) {
        const bx = col * cw + offset + gap * 0.5;
        const by = row * rh + gap * 0.5;
        const bw = cw - gap;
        const bh = rh - gap;

        // Kiln-fired mottled terracotta / warm Oulu Kauppahalli brick tones
        const tone = rng();
        const red = Math.floor(124 + tone * 50 + (rng() - 0.5) * 14);
        const grn = Math.floor(red * (0.33 + rng() * 0.08));
        const blu = Math.floor(red * (0.24 + rng() * 0.06));
        a.fillStyle = `rgb(${red},${grn},${blu})`;
        a.fillRect(bx, by, bw, bh);

        // Brick face relief & subtle roughness variation
        const hv = Math.floor(185 + rng() * 55);
        h.fillStyle = `rgb(${hv},${hv},${hv})`;
        h.fillRect(bx + 1, by + 1, bw - 2, bh - 2);

        const rv = Math.floor(168 + rng() * 48);
        r.fillStyle = `rgb(${rv},${rv},${rv})`;
        r.fillRect(bx, by, bw, bh);
      }
    }

    this.overlayNoise(a, size, 0.10, 1.0);
    this.overlayNoise(h, size, 0.14, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 1, 1),
      normalMap: this.heightCanvasToNormalTex(cHgt, 2.0, 1, 1),
      roughnessMap: this.wrapTex(cRgh, false, 1, 1),
    };
  }

  // 3.4 Mat_GranaryRed: Weathered Finnish red ochre (punamulta) vertical timber planks
  private createTimberPBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(303);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = '#7b2318';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#c8c8c8';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#d4d4d4';
    r.fillRect(0, 0, size, size);

    const plankCount = 16;
    const pw = size / plankCount;

    for (let i = 0; i < plankCount; i++) {
      const px = i * pw;
      const shade = 105 + Math.floor(rng() * 34);
      const g = Math.floor(shade * 0.27);
      const b = Math.floor(shade * 0.19);
      a.fillStyle = `rgb(${shade},${g},${b})`;
      a.fillRect(px + 3, 0, pw - 6, size);

      // Plank height variation + deep recessed board-and-batten seam
      const hv = Math.floor(170 + rng() * 50);
      h.fillStyle = `rgb(${hv},${hv},${hv})`;
      h.fillRect(px + 4, 0, pw - 8, size);
      h.fillStyle = '#202020';
      h.fillRect(px, 0, 5, size);
      a.fillStyle = 'rgba(26, 8, 6, 0.72)';
      a.fillRect(px, 0, 4, size);

      // Vertical wood grain streaks + subtle weathered timber silvering
      for (let s = 0; s < 18; s++) {
        const sx = px + 5 + rng() * (pw - 10);
        const sw = 1 + rng() * 2.5;
        const dark = rng() < 0.72;
        a.fillStyle = dark ? 'rgba(34, 10, 6, 0.22)' : 'rgba(195, 165, 140, 0.14)';
        a.fillRect(sx, 0, sw, size);
        h.fillStyle = dark ? 'rgba(90, 90, 90, 0.24)' : 'rgba(235, 235, 235, 0.18)';
        h.fillRect(sx, 0, sw, size);
      }

      const rv = Math.floor(185 + rng() * 48);
      r.fillStyle = `rgb(${rv},${rv},${rv})`;
      r.fillRect(px + 3, 0, pw - 6, size);
    }

    this.overlayNoise(a, size, 0.08, 1.0);
    this.overlayNoise(h, size, 0.12, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 2, 2),
      normalMap: this.heightCanvasToNormalTex(cHgt, 2.0, 2, 2),
      roughnessMap: this.wrapTex(cRgh, false, 2, 2),
    };
  }

  // 3.5 Mat_TheatreConcrete: Board-formed brutalist concrete panels with formwork tie-holes
  private createTheatreConcretePBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(404);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = '#9a9892';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#c4c4c4';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#cfcfcf';
    r.fillRect(0, 0, size, size);

    // Subtle horizontal board-formwork slats
    const boardH = 32;
    for (let y = 0; y < size; y += boardH) {
      const v = 144 + Math.floor((rng() - 0.5) * 16);
      a.fillStyle = `rgb(${v},${v - 2},${v - 6})`;
      a.fillRect(0, y, size, boardH - 1);
      const hv = 186 + Math.floor((rng() - 0.5) * 18);
      h.fillStyle = `rgb(${hv},${hv},${hv})`;
      h.fillRect(0, y, size, boardH - 1);
      h.fillStyle = '#8e8e8e';
      h.fillRect(0, y, size, 2);
    }

    // Large architectural panel joints (2x4 grid)
    const pCols = 2;
    const pRows = 4;
    const pw = size / pCols;
    const ph = size / pRows;

    for (let row = 0; row < pRows; row++) {
      for (let col = 0; col < pCols; col++) {
        const px = col * pw;
        const py = row * ph;
        a.strokeStyle = 'rgba(42, 40, 38, 0.45)';
        a.lineWidth = 4;
        a.strokeRect(px + 2, py + 2, pw - 4, ph - 4);

        h.strokeStyle = '#383838';
        h.lineWidth = 5;
        h.strokeRect(px + 2, py + 2, pw - 4, ph - 4);

        // Characteristic brutalist circular formwork tie-holes (4 per panel)
        const holes: Array<[number, number]> = [
          [px + pw * 0.22, py + ph * 0.28],
          [px + pw * 0.78, py + ph * 0.28],
          [px + pw * 0.22, py + ph * 0.72],
          [px + pw * 0.78, py + ph * 0.72],
        ];
        for (const [tx, ty] of holes) {
          a.fillStyle = 'rgba(40, 38, 36, 0.72)';
          a.beginPath();
          a.arc(tx, ty, 6.5, 0, Math.PI * 2);
          a.fill();
          h.fillStyle = '#181818';
          h.beginPath();
          h.arc(tx, ty, 7.5, 0, Math.PI * 2);
          h.fill();
        }
      }
    }

    // Subtle Nordic rain-wash streaks & mineral grain
    for (let i = 0; i < 65; i++) {
      const sx = rng() * size;
      const sw = 6 + rng() * 24;
      const g = a.createLinearGradient(sx, 0, sx, size);
      g.addColorStop(0, 'rgba(52, 50, 48, 0.10)');
      g.addColorStop(0.6, 'rgba(52, 50, 48, 0.03)');
      g.addColorStop(1, 'rgba(52, 50, 48, 0.0)');
      a.fillStyle = g;
      a.fillRect(sx, 0, sw, size);
    }

    this.overlayNoise(a, size, 0.10, 1.0);
    this.overlayNoise(h, size, 0.16, 1.0);
    this.overlayNoise(r, size, 0.14, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 2, 2),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.65, 2, 2),
      roughnessMap: this.wrapTex(cRgh, false, 2, 2),
    };
  }

  // 3.6 Mat_CopperDome: Standing-seam verdigris copper patina
  private createCopperDomePBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(505);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    // Rich verdigris seafoam-jade patina base
    a.fillStyle = '#3f8474';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#909090';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#8a8a8a'; // semi-satin oxidized metal
    r.fillRect(0, 0, size, size);

    // Organic mottled turquoise / deep oxidized bronze patches
    for (let i = 0; i < 90; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const rad = 36 + rng() * 110;
      const g = a.createRadialGradient(x, y, 4, x, y, rad);
      const bright = rng() < 0.55;
      g.addColorStop(0, bright ? 'rgba(104, 178, 156, 0.24)' : 'rgba(34, 72, 66, 0.28)');
      g.addColorStop(1, 'rgba(60, 125, 112, 0)');
      a.fillStyle = g;
      a.fillRect(x - rad, y - rad, rad * 2, rad * 2);

      const gr = r.createRadialGradient(x, y, 4, x, y, rad);
      gr.addColorStop(0, bright ? 'rgba(165, 165, 165, 0.28)' : 'rgba(85, 85, 85, 0.28)');
      gr.addColorStop(1, 'rgba(128, 128, 128, 0)');
      r.fillStyle = gr;
      r.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }

    // Crisp vertical standing-seam copper ribs + horizontal sheet overlaps
    const seams = 12;
    const sw = size / seams;
    for (let i = 0; i < seams; i++) {
      const sx = i * sw;
      // Dark oxidized patina line along seam base
      a.fillStyle = 'rgba(24, 48, 44, 0.52)';
      a.fillRect(sx - 5, 0, 16, size);
      a.fillStyle = 'rgba(128, 198, 178, 0.45)';
      a.fillRect(sx, 0, 6, size);

      // Raised rib in heightmap
      h.fillStyle = '#f5f5f5';
      h.fillRect(sx, 0, 8, size);
      h.fillStyle = '#4a4a4a';
      h.fillRect(sx + 8, 0, 4, size);

      // Metallic polished highlight on rib crest
      r.fillStyle = '#4e4e4e';
      r.fillRect(sx, 0, 7, size);
    }

    // Horizontal sheet fold seams
    for (let y = 256; y < size; y += 256) {
      a.fillStyle = 'rgba(24, 48, 44, 0.32)';
      a.fillRect(0, y, size, 4);
      h.fillStyle = '#dcdcdc';
      h.fillRect(0, y, size, 4);
    }

    this.overlayNoise(a, size, 0.08, 1.0);
    this.overlayNoise(h, size, 0.09, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 2, 2),
      normalMap: this.heightCanvasToNormalTex(cHgt, 2.0, 2, 2),
      roughnessMap: this.wrapTex(cRgh, false, 2, 2),
    };
  }

  // 3.7 Mat_CobblePlaza: Nordic granite cobblestones with glossy worn crowns & matte sand joints
  private createCobblePlazaPBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(606);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    // Dark sandy mortar bed
    a.fillStyle = '#45423d';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#242424';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#f0f0f0';
    r.fillRect(0, 0, size, size);

    const rows = 24;
    const cols = 16;
    const rh = size / rows;
    const cw = size / cols;

    for (let row = 0; row < rows; row++) {
      const off = (row % 2) * (cw * 0.5);
      for (let col = -1; col <= cols; col++) {
        const jx = (rng() - 0.5) * 4;
        const jy = (rng() - 0.5) * 3;
        const x = col * cw + off + 4 + jx;
        const y = row * rh + 4 + jy;
        const w = cw - 8;
        const ht = rh - 8;

        // Nordic granite palette: cool grey, warm rose-granite, dark charcoal
        const pick = rng();
        let cr: number, cg: number, cb: number;
        if (pick < 0.35) {
          const v = 112 + Math.floor(rng() * 34);
          cr = v + 10; cg = v; cb = v - 4; // warm rose granite
        } else if (pick < 0.72) {
          const v = 96 + Math.floor(rng() * 36);
          cr = v; cg = v + 2; cb = v + 6; // cool grey granite
        } else {
          const v = 68 + Math.floor(rng() * 24);
          cr = v + 2; cg = v + 2; cb = v + 4; // dark granite
        }

        const cx = x + w * 0.5;
        const cy = y + ht * 0.5;
        a.fillStyle = `rgb(${cr},${cg},${cb})`;
        a.beginPath();
        a.roundRect(x, y, w, ht, 6);
        a.fill();

        // Domed cobble crown in heightmap
        const gh = h.createRadialGradient(cx, cy, 2, cx, cy, Math.max(w, ht) * 0.65);
        const peak = 195 + Math.floor(rng() * 50);
        gh.addColorStop(0, `rgb(${peak},${peak},${peak})`);
        gh.addColorStop(0.8, 'rgb(145,145,145)');
        gh.addColorStop(1, 'rgb(52,52,52)');
        h.fillStyle = gh;
        h.beginPath();
        h.roundRect(x, y, w, ht, 6);
        h.fill();

        // Polished granite top catches golden sun (roughness ~0.46)
        const rv = 105 + Math.floor(rng() * 44);
        r.fillStyle = `rgb(${rv},${rv},${rv})`;
        r.beginPath();
        r.roundRect(x + 2, y + 2, w - 4, ht - 4, 5);
        r.fill();
      }
    }

    this.overlayNoise(a, size, 0.09, 1.0);
    this.overlayNoise(h, size, 0.10, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 3, 3),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.8, 3, 3),
      roughnessMap: this.wrapTex(cRgh, false, 3, 3),
    };
  }

  // 3.8 Mat_ParkGrass: Organic textured Nordic meadow grass
  private createParkGrassPBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(707);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = '#364d26';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#787878';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#dedede';
    r.fillRect(0, 0, size, size);

    // Organic soil/moss/clover mottling patches
    for (let i = 0; i < 120; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const rad = 28 + rng() * 95;
      const g = a.createRadialGradient(x, y, 2, x, y, rad);
      const t = rng();
      if (t < 0.45) {
        g.addColorStop(0, 'rgba(84, 108, 42, 0.28)'); // warm sunlit olive grass
      } else if (t < 0.80) {
        g.addColorStop(0, 'rgba(34, 56, 26, 0.30)'); // deep mossy green
      } else {
        g.addColorStop(0, 'rgba(116, 98, 46, 0.22)'); // early autumn golden meadow
      }
      g.addColorStop(1, 'rgba(54, 77, 38, 0)');
      a.fillStyle = g;
      a.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }

    // Fine directional grass blade tufts
    for (let i = 0; i < 14000; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const len = 4 + rng() * 9;
      const ang = (rng() - 0.5) * 1.4;
      const bright = rng();
      if (bright < 0.5) {
        a.strokeStyle = 'rgba(92, 118, 48, 0.36)';
        h.strokeStyle = 'rgba(210, 210, 210, 0.45)';
      } else if (bright < 0.88) {
        a.strokeStyle = 'rgba(36, 54, 24, 0.40)';
        h.strokeStyle = 'rgba(65, 65, 65, 0.45)';
      } else {
        a.strokeStyle = 'rgba(168, 134, 56, 0.34)'; // scattered golden birch leaf flecks
        h.strokeStyle = 'rgba(225, 225, 225, 0.45)';
      }
      a.lineWidth = 1.2;
      a.beginPath();
      a.moveTo(x, y);
      a.lineTo(x + Math.sin(ang) * len, y - Math.cos(ang) * len);
      a.stroke();

      h.lineWidth = 1.4;
      h.beginPath();
      h.moveTo(x, y);
      h.lineTo(x + Math.sin(ang) * len, y - Math.cos(ang) * len);
      h.stroke();
    }

    this.overlayNoise(r, size, 0.14, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 3, 3),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.0, 3, 3),
      roughnessMap: this.wrapTex(cRgh, false, 3, 3),
    };
  }

  // 3.9 Mat_CathedralWall & Mat_CityHallOchre: Clean, uniform Empire / Neo-Renaissance stucco plaster
  private createStuccoPBR(baseHex: string, seed: number): PBRMapSet {
    const size = 1024;
    const rng = makeRng(seed * 919);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = baseHex;
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#848484';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#c8c8c8';
    r.fillRect(0, 0, size, size);

    // Delicate classical Empire horizontal ashlar scoring & faint vertical joints (zero blotches!)
    a.strokeStyle = 'rgba(82, 66, 44, 0.08)';
    h.strokeStyle = 'rgba(98, 98, 98, 0.28)';
    a.lineWidth = 2;
    h.lineWidth = 2;
    for (let row = 0; row < 8; row++) {
      const y = row * 128;
      a.beginPath();
      a.moveTo(0, y);
      a.lineTo(size, y);
      a.stroke();
      h.beginPath();
      h.moveTo(0, y);
      h.lineTo(size, y);
      h.stroke();

      const offset = (row % 2) * 128;
      for (let x = offset; x < size; x += 256) {
        a.beginPath();
        a.moveTo(x, y);
        a.lineTo(x, y + 128);
        a.stroke();
      }
    }

    // Subtle micro-plaster sand grain
    for (let i = 0; i < 4000; i++) {
      const x = rng() * size;
      const y = rng() * size;
      a.fillStyle = rng() < 0.5 ? 'rgba(255, 250, 238, 0.05)' : 'rgba(90, 72, 48, 0.045)';
      a.fillRect(x, y, 2, 2);
    }

    this.overlayNoise(a, size, 0.025, 1.0);
    this.overlayNoise(h, size, 0.09, 1.0);
    this.overlayNoise(r, size, 0.05, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 2, 2),
      normalMap: this.heightCanvasToNormalTex(cHgt, 0.45, 2, 2),
      roughnessMap: this.wrapTex(cRgh, false, 2, 2),
    };
  }

  // 3.10 Mat_WarmGlass: Seamlessly tileable soft golden-amber architectural glass (zero horizontal zebra seams!)
  private createWarmGlassPBR(): PBRMapSet {
    const size = 1024;
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);
    const [cEm, e] = this.makeCanvas(size);

    // Smooth symmetric vertical wrap (y=0 matches y=size cleanly -> zero dark-to-orange bands on tall facades!)
    const gAlb = a.createLinearGradient(0, 0, 0, size);
    gAlb.addColorStop(0.0, '#626d78');
    gAlb.addColorStop(0.24, '#8d8068');
    gAlb.addColorStop(0.52, '#c89e60');
    gAlb.addColorStop(0.80, '#8d8068');
    gAlb.addColorStop(1.0, '#626d78');
    a.fillStyle = gAlb;
    a.fillRect(0, 0, size, size);

    // Gentle horizontal warm interior depth wash (wraps cleanly left-to-right)
    const gHoriz = a.createLinearGradient(0, 0, size, 0);
    gHoriz.addColorStop(0.0, 'rgba(30, 38, 50, 0.14)');
    gHoriz.addColorStop(0.28, 'rgba(255, 224, 158, 0.12)');
    gHoriz.addColorStop(0.52, 'rgba(255, 232, 174, 0.16)');
    gHoriz.addColorStop(0.76, 'rgba(255, 220, 150, 0.10)');
    gHoriz.addColorStop(1.0, 'rgba(30, 38, 50, 0.14)');
    a.fillStyle = gHoriz;
    a.fillRect(0, 0, size, size);

    // Mirror-smooth sky-reflective glass with delicate flat architectural pane joints
    h.fillStyle = '#808080';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#1e1e1e'; // ~0.12 glossy reflective glass
    r.fillRect(0, 0, size, size);

    a.fillStyle = 'rgba(34, 40, 48, 0.28)';
    h.fillStyle = '#9c9c9c';
    r.fillStyle = '#5a5a5a';
    for (let x = 0; x < size; x += 128) {
      a.fillRect(x, 0, 2, size);
      h.fillRect(x, 0, 2, size);
      r.fillRect(x, 0, 2, size);
    }
    for (let y = 0; y < size; y += 256) {
      a.fillRect(0, y, size, 3);
      h.fillRect(0, y, size, 3);
      r.fillRect(0, y, size, 3);
    }

    // Soft, symmetric warm golden-cream interior foyer emissive (matches concept_05 & library_saari.jpg!)
    const gEm = e.createLinearGradient(0, 0, 0, size);
    gEm.addColorStop(0.0, '#78562b');
    gEm.addColorStop(0.25, '#bc8e48');
    gEm.addColorStop(0.52, '#f0c678');
    gEm.addColorStop(0.78, '#bc8e48');
    gEm.addColorStop(1.0, '#78562b');
    e.fillStyle = gEm;
    e.fillRect(0, 0, size, size);

    // Subtle interior ceiling-fixture warm light pools (wrapped cleanly)
    for (const cx of [190, 512, 834]) {
      const rg = e.createRadialGradient(cx, size * 0.52, 24, cx, size * 0.52, 240);
      rg.addColorStop(0, 'rgba(255, 224, 152, 0.24)');
      rg.addColorStop(1, 'rgba(255, 200, 118, 0.0)');
      e.fillStyle = rg;
      e.fillRect(0, 0, size, size);
    }

    return {
      map: this.wrapTex(cAlb, true, 1, 1),
      normalMap: this.heightCanvasToNormalTex(cHgt, 0.32, 1, 1),
      roughnessMap: this.wrapTex(cRgh, false, 1, 1),
      emissiveMap: this.wrapTex(cEm, true, 1, 1),
    };
  }

  // 3.11 Mat_AutumnFoliage & Mat_AutumnFoliageGold: Isotropic circular leaf-cluster stipple (zero UV stripes)
  private createFoliagePBR(golden: boolean): PBRMapSet {
    const size = 512;
    const rng = makeRng(golden ? 1717 : 1616);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = golden ? '#6e521e' : '#2d471e';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#707070';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#c8c8c8';
    r.fillRect(0, 0, size, size);

    const palette = golden
      ? ['#9e7624', '#c9972e', '#7d5e20', '#deb040', '#5f4b1c', '#b57c26']
      : ['#3a5824', '#4d6f2c', '#2a431b', '#667f30', '#87782c', '#354f21'];

    // Purely isotropic circular leaf stipple dabs (wrapped toroidally so zero seams or directional bands!)
    for (let i = 0; i < 3200; i++) {
      const cx = rng() * size;
      const cy = rng() * size;
      const rad = 3.0 + rng() * 5.5;
      const col = palette[Math.floor(rng() * palette.length)];
      const hv = 105 + Math.floor(rng() * 115);
      const rv = 158 + Math.floor(rng() * 68);

      for (const ox of [-size, 0, size]) {
        const px = cx + ox;
        if (px + rad < 0 || px - rad > size) continue;
        for (const oy of [-size, 0, size]) {
          const py = cy + oy;
          if (py + rad < 0 || py - rad > size) continue;

          a.fillStyle = col;
          a.beginPath();
          a.arc(px, py, rad, 0, Math.PI * 2);
          a.fill();

          h.fillStyle = `rgb(${hv},${hv},${hv})`;
          h.beginPath();
          h.arc(px, py, rad, 0, Math.PI * 2);
          h.fill();

          r.fillStyle = `rgb(${rv},${rv},${rv})`;
          r.beginPath();
          r.arc(px, py, rad, 0, Math.PI * 2);
          r.fill();
        }
      }
    }

    return {
      map: this.wrapTex(cAlb, true, 3, 3),
      normalMap: this.heightCanvasToNormalTex(cHgt, 0.7, 3, 3),
      roughnessMap: this.wrapTex(cRgh, false, 3, 3),
    };
  }

  private createBrakeBoardTexture(label: string, bg: string, fg: string): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 512;
    c.height = 384;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 512, 384);
    ctx.strokeStyle = fg;
    ctx.lineWidth = 20;
    ctx.strokeRect(18, 18, 476, 348);
    ctx.fillStyle = fg;
    ctx.font = '800 176px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, 256, 198);
    const tex = new THREE.CanvasTexture(c);
    tex.flipY = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = this.maxAnisotropy;
    return tex;
  }

  private createGantryFasciaTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    const grad = ctx.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, '#181c24');
    grad.addColorStop(0.5, '#222833');
    grad.addColorStop(1, '#14171f');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 1024, 256);

    // Subtle Nordic golden-hour racing accent bars
    ctx.fillStyle = '#ffae42';
    ctx.fillRect(0, 0, 1024, 14);
    ctx.fillStyle = '#e03c1f';
    ctx.fillRect(0, 242, 1024, 14);

    ctx.fillStyle = '#f8f2e6';
    ctx.font = '800 96px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('OULU STREET GP', 512, 132);

    const tex = new THREE.CanvasTexture(c);
    tex.flipY = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = this.maxAnisotropy;
    return tex;
  }

  private createWoodDeckPBR(): PBRMapSet {
    const size = 512;
    const rng = makeRng(1111);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = '#6c5c4c';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#b4b4b4';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#d4d4d4';
    r.fillRect(0, 0, size, size);

    const planks = 12;
    const ph = size / planks;
    for (let i = 0; i < planks; i++) {
      const py = i * ph;
      const v = 92 + Math.floor(rng() * 30);
      a.fillStyle = `rgb(${v + 14},${v + 2},${v - 10})`;
      a.fillRect(0, py + 2, size, ph - 4);
      a.fillStyle = 'rgba(20, 16, 12, 0.72)';
      a.fillRect(0, py, size, 3);
      h.fillStyle = '#242424';
      h.fillRect(0, py, size, 3);
      const hv = 165 + Math.floor(rng() * 45);
      h.fillStyle = `rgb(${hv},${hv},${hv})`;
      h.fillRect(0, py + 3, size, ph - 5);
    }
    this.overlayNoise(a, size, 0.12, 1.0);
    this.overlayNoise(h, size, 0.14, 1.0);
    return {
      map: this.wrapTex(cAlb, true, 2, 2),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.6, 2, 2),
      roughnessMap: this.wrapTex(cRgh, false, 2, 2),
    };
  }

  private createBirchBarkPBR(): PBRMapSet {
    const size = 512;
    const rng = makeRng(1212);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    // Nordic silver-birch papery white bark
    a.fillStyle = '#e5e0d6';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#c8c8c8';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#d6d6d6';
    r.fillRect(0, 0, size, size);

    // Characteristic dark horizontal lenticels & fissured lower bark marks
    for (let i = 0; i < 160; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const w = 14 + rng() * 48;
      const ht = 2 + rng() * 6;
      a.fillStyle = rng() < 0.7 ? 'rgba(34, 30, 28, 0.78)' : 'rgba(92, 82, 72, 0.45)';
      a.fillRect(x, y, w, ht);
      h.fillStyle = 'rgba(42, 42, 42, 0.7)';
      h.fillRect(x, y, w, ht);
    }
    this.overlayNoise(a, size, 0.08, 1.0);
    this.overlayNoise(h, size, 0.16, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 1, 2),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.4, 1, 2),
      roughnessMap: this.wrapTex(cRgh, false, 1, 2),
    };
  }

  // 3.12 Mat_Sidewalk: Warm Nordic granite pedestrian paving slabs (matches concept_04 & Oulu streets)
  private createNordicPavingPBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(1313);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    // Recessed warm sandy joint bed
    a.fillStyle = '#534f49';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#383838';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#e8e8e8';
    r.fillRect(0, 0, size, size);

    const rows = 12;
    const cols = 8;
    const rh = size / rows;
    const cw = size / cols;
    const gap = 4.5;

    for (let row = 0; row < rows; row++) {
      const off = (row % 2) * (cw * 0.5);
      for (let col = -1; col <= cols; col++) {
        const x = col * cw + off + gap * 0.5;
        const y = row * rh + gap * 0.5;
        const w = cw - gap;
        const ht = rh - gap;

        // Warm Nordic granite slab palette (warm taupe-grey, subtle rose granite, cool silver granite)
        const pick = rng();
        let cr: number, cg: number, cb: number;
        if (pick < 0.42) {
          const v = 124 + Math.floor(rng() * 24);
          cr = v + 8; cg = v + 3; cb = v - 4;
        } else if (pick < 0.78) {
          const v = 112 + Math.floor(rng() * 26);
          cr = v + 3; cg = v + 2; cb = v;
        } else {
          const v = 96 + Math.floor(rng() * 22);
          cr = v + 6; cg = v + 1; cb = v - 2;
        }
        a.fillStyle = `rgb(${cr},${cg},${cb})`;
        a.fillRect(x, y, w, ht);

        // Subtle stone bevel border highlight
        a.strokeStyle = 'rgba(235, 228, 215, 0.14)';
        a.lineWidth = 2;
        a.strokeRect(x + 2, y + 2, w - 4, ht - 4);

        const hv = 178 + Math.floor(rng() * 38);
        h.fillStyle = `rgb(${hv},${hv},${hv})`;
        h.fillRect(x + 2, y + 2, w - 4, ht - 4);

        const rv = 152 + Math.floor(rng() * 44);
        r.fillStyle = `rgb(${rv},${rv},${rv})`;
        r.fillRect(x, y, w, ht);
      }
    }

    // Fine granite mineral speckle + subtle organic weathering
    for (let i = 0; i < 6500; i++) {
      const sx = rng() * size;
      const sy = rng() * size;
      a.fillStyle = rng() < 0.5 ? 'rgba(240, 232, 220, 0.16)' : 'rgba(42, 38, 34, 0.18)';
      a.fillRect(sx, sy, 2, 2);
    }
    this.overlayNoise(a, size, 0.08, 1.0);
    this.overlayNoise(h, size, 0.12, 1.0);
    this.overlayNoise(r, size, 0.10, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 1, 1),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.25, 1, 1),
      roughnessMap: this.wrapTex(cRgh, false, 1, 1),
    };
  }

  // 3.13 Mat_CityGround: Warm Nordic urban courtyard granite paving & plaza stone (eliminates flat grey wasteland)
  private createCityGroundPBR(): PBRMapSet {
    const size = 1024;
    const rng = makeRng(1414);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = '#4f4c48';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#404040';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#e0e0e0';
    r.fillRect(0, 0, size, size);

    // 12m world tile -> 16x16 courtyard stone paver grid (~0.75m stone flags + warm mineral mottling)
    const grid = 16;
    const cell = size / grid;
    for (let row = 0; row < grid; row++) {
      const off = (row % 2) * (cell * 0.5);
      for (let col = -1; col <= grid; col++) {
        const x = col * cell + off + 2;
        const y = row * cell + 2;
        const w = cell - 4;
        const ht = cell - 4;
        const v = 90 + Math.floor(rng() * 30);
        const warm = rng() < 0.5 ? 6 : 2;
        a.fillStyle = `rgb(${v + warm},${v + 2},${v - 2})`;
        a.fillRect(x, y, w, ht);

        const hv = 165 + Math.floor(rng() * 44);
        h.fillStyle = `rgb(${hv},${hv},${hv})`;
        h.fillRect(x + 1, y + 1, w - 2, ht - 2);

        const rv = 172 + Math.floor(rng() * 48);
        r.fillStyle = `rgb(${rv},${rv},${rv})`;
        r.fillRect(x, y, w, ht);
      }
    }

    // Soft organic urban plaza weathering patches so aerial & mid-ground courtyards look varied and natural
    for (let i = 0; i < 65; i++) {
      const cx = rng() * size;
      const cy = rng() * size;
      const rad = 40 + rng() * 110;
      const g = a.createRadialGradient(cx, cy, 4, cx, cy, rad);
      const t = rng();
      g.addColorStop(
        0,
        t < 0.45
          ? 'rgba(132, 122, 108, 0.20)'
          : t < 0.8
            ? 'rgba(58, 56, 52, 0.22)'
            : 'rgba(110, 96, 78, 0.16)'
      );
      g.addColorStop(1, 'rgba(90, 86, 80, 0)');
      a.fillStyle = g;
      a.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
    }

    this.overlayNoise(a, size, 0.10, 1.0);
    this.overlayNoise(h, size, 0.14, 1.0);
    this.overlayNoise(r, size, 0.12, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 1, 1),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.05, 1, 1),
      roughnessMap: this.wrapTex(cRgh, false, 1, 1),
    };
  }

  // 3.14 Mat_Seawall / Mat_Granite / Mat_GraniteCurb: Dressed Nordic granite masonry blocks
  private createGraniteMasonryPBR(): PBRMapSet {
    const size = 512;
    const rng = makeRng(1515);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = '#474542';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#323232';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#dcdcdc';
    r.fillRect(0, 0, size, size);

    const rows = 8;
    const cols = 4;
    const rh = size / rows;
    const cw = size / cols;
    for (let row = 0; row < rows; row++) {
      const off = (row % 2) * (cw * 0.5);
      for (let col = -1; col <= cols; col++) {
        const x = col * cw + off + 3;
        const y = row * rh + 3;
        const w = cw - 6;
        const ht = rh - 6;
        const v = 104 + Math.floor(rng() * 34);
        const rose = rng() < 0.35 ? 10 : 3;
        a.fillStyle = `rgb(${v + rose},${v + 2},${v - 1})`;
        a.fillRect(x, y, w, ht);

        const hv = 175 + Math.floor(rng() * 55);
        h.fillStyle = `rgb(${hv},${hv},${hv})`;
        h.fillRect(x + 2, y + 2, w - 4, ht - 4);

        const rv = 216 + Math.floor(rng() * 32); // Matte dressed granite (~0.85..0.97 roughness)
        r.fillStyle = `rgb(${rv},${rv},${rv})`;
        r.fillRect(x, y, w, ht);
      }
    }
    this.overlayNoise(a, size, 0.12, 1.0);
    this.overlayNoise(h, size, 0.16, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 1, 1),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.45, 1, 1),
      roughnessMap: this.wrapTex(cRgh, false, 1, 1),
    };
  }

  // 3.14b Polished monolithic speckled Nordic granite (Oulu's Rotuaarin Pallo sculpture — zero brick/mortar lines!)
  private createPolishedGranitePBR(): PBRMapSet {
    const size = 512;
    const rng = makeRng(1599);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    // Classic Nordic rose-grey granite matrix (seamless toroidal crystal speckle)
    a.fillStyle = '#8b847d';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#808080';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#565656'; // smooth polished stone (~0.34 base roughness)
    r.fillRect(0, 0, size, size);

    // Subtle monolithic mineral veining clouds
    for (let i = 0; i < 42; i++) {
      const cx = rng() * size;
      const cy = rng() * size;
      const rad = 28 + rng() * 68;
      const g = a.createRadialGradient(cx, cy, 4, cx, cy, rad);
      g.addColorStop(0, rng() < 0.5 ? 'rgba(168, 152, 140, 0.22)' : 'rgba(92, 88, 86, 0.20)');
      g.addColorStop(1, 'rgba(138, 132, 125, 0)');
      a.fillStyle = g;
      a.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
    }

    // Fine crystalline Nordic granite mineral grains (quartz, warm pink feldspar, dark biotite mica)
    for (let i = 0; i < 18000; i++) {
      const x = rng() * size;
      const y = rng() * size;
      const rad = 0.8 + rng() * 1.8;
      const pick = rng();
      if (pick < 0.30) {
        a.fillStyle = 'rgba(218, 212, 204, 0.55)'; // pale quartz
        r.fillStyle = 'rgba(66, 66, 66, 0.50)';
      } else if (pick < 0.58) {
        a.fillStyle = 'rgba(176, 146, 132, 0.52)'; // Nordic pink feldspar
        r.fillStyle = 'rgba(84, 84, 84, 0.45)';
      } else if (pick < 0.86) {
        a.fillStyle = 'rgba(46, 46, 50, 0.62)'; // dark biotite mica
        r.fillStyle = 'rgba(98, 98, 98, 0.50)';
      } else {
        a.fillStyle = 'rgba(122, 120, 118, 0.48)'; // grey granite grain
        r.fillStyle = 'rgba(74, 74, 74, 0.45)';
      }
      a.fillRect(x, y, rad, rad);
      r.fillRect(x, y, rad, rad);
    }

    this.overlayNoise(h, size, 0.05, 1.0);
    return {
      map: this.wrapTex(cAlb, true, 2, 2),
      normalMap: this.heightCanvasToNormalTex(cHgt, 0.22, 2, 2),
      roughnessMap: this.wrapTex(cRgh, false, 2, 2),
    };
  }

  // 3.15 Mat_BarrierConcrete: Weathered street-circuit precast concrete Jersey barriers
  private createConcreteBarrierPBR(): PBRMapSet {
    const size = 512;
    const rng = makeRng(1818);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = '#979188';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#b0b0b0';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#e8e8e8'; // Matte precast concrete (~0.91 roughness, zero white specular blowout)
    r.fillRect(0, 0, size, size);

    // Precast segment joints along the barrier length
    for (const y of [0, 256]) {
      a.fillStyle = 'rgba(38, 36, 34, 0.55)';
      a.fillRect(0, y, size, 6);
      h.fillStyle = '#303030';
      h.fillRect(0, y, size, 6);
    }
    // Subtle road grime & rubber brush scuffs
    for (let i = 0; i < 24; i++) {
      const sx = rng() * size;
      const sy = rng() * size;
      const sw = 12 + rng() * 38;
      const sh = 35 + rng() * 90;
      a.fillStyle = rng() < 0.6 ? 'rgba(52, 50, 48, 0.14)' : 'rgba(218, 212, 200, 0.12)';
      a.fillRect(sx, sy, sw, sh);
    }
    this.overlayNoise(a, size, 0.11, 1.0);
    this.overlayNoise(h, size, 0.18, 1.0);
    this.overlayNoise(r, size, 0.14, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 1, 1),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.2, 1, 1),
      roughnessMap: this.wrapTex(cRgh, false, 1, 1),
    };
  }

  // 3.16 Mat_DarkRoof / Mat_Bldg_RoofMetal: Finnish dark slate-charcoal standing-seam roofing
  private createStandingSeamRoofPBR(): PBRMapSet {
    const size = 512;
    const rng = makeRng(1919);
    const [cAlb, a] = this.makeCanvas(size);
    const [cHgt, h] = this.makeCanvas(size);
    const [cRgh, r] = this.makeCanvas(size);

    a.fillStyle = '#2d3139';
    a.fillRect(0, 0, size, size);
    h.fillStyle = '#888888';
    h.fillRect(0, 0, size, size);
    r.fillStyle = '#868686';
    r.fillRect(0, 0, size, size);

    const seams = 16;
    const sw = size / seams;
    for (let i = 0; i < seams; i++) {
      const sx = i * sw;
      const shade = 42 + Math.floor(rng() * 14);
      a.fillStyle = `rgb(${shade},${shade + 3},${shade + 9})`;
      a.fillRect(sx + 4, 0, sw - 6, size);
      a.fillStyle = 'rgba(18, 20, 26, 0.65)';
      a.fillRect(sx, 0, 4, size);
      h.fillStyle = '#e8e8e8';
      h.fillRect(sx, 0, 5, size);
      r.fillStyle = '#5e5e5e';
      r.fillRect(sx, 0, 5, size);
    }
    this.overlayNoise(a, size, 0.06, 1.0);
    this.overlayNoise(r, size, 0.09, 1.0);

    return {
      map: this.wrapTex(cAlb, true, 2, 2),
      normalMap: this.heightCanvasToNormalTex(cHgt, 1.5, 2, 2),
      roughnessMap: this.wrapTex(cRgh, false, 2, 2),
    };
  }

  // 3.17 Mat_SignChevron: Crisp FIA black-and-amber corner chevron warning board texture
  private createChevronTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 512;
    c.height = 256;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#151820';
    ctx.fillRect(0, 0, 512, 256);

    ctx.fillStyle = '#ff9818';
    for (let i = -1; i < 4; i++) {
      const bx = i * 160 + 28;
      ctx.beginPath();
      ctx.moveTo(bx, 18);
      ctx.lineTo(bx + 76, 18);
      ctx.lineTo(bx + 148, 128);
      ctx.lineTo(bx + 76, 238);
      ctx.lineTo(bx, 238);
      ctx.lineTo(bx + 72, 128);
      ctx.closePath();
      ctx.fill();
    }
    ctx.strokeStyle = '#ff9818';
    ctx.lineWidth = 14;
    ctx.strokeRect(7, 7, 498, 242);

    const tex = new THREE.CanvasTexture(c);
    tex.flipY = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = this.maxAnisotropy;
    return tex;
  }

  // 3.18 Soft elliptical under-chassis + 4-tire AO contact shadow texture for Porsche 911 grounding
  private createContactShadowTexture(): THREE.CanvasTexture {
    const w = 256;
    const h = 512;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);

    // Broad soft chassis belly shadow
    ctx.save();
    ctx.translate(w * 0.5, h * 0.5);
    ctx.scale(1.0, 2.0);
    const gBody = ctx.createRadialGradient(0, 0, 20, 0, 0, w * 0.48);
    gBody.addColorStop(0.0, 'rgba(4, 5, 9, 0.72)');
    gBody.addColorStop(0.58, 'rgba(4, 5, 9, 0.56)');
    gBody.addColorStop(0.84, 'rgba(4, 5, 9, 0.22)');
    gBody.addColorStop(1.0, 'rgba(4, 5, 9, 0.0)');
    ctx.fillStyle = gBody;
    ctx.beginPath();
    ctx.arc(0, 0, w * 0.48, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Tight dark ambient occlusion pools right beneath the 4 tire contact patches
    const wheels: Array<[number, number]> = [
      [w * 0.18, h * 0.25],
      [w * 0.82, h * 0.25],
      [w * 0.18, h * 0.75],
      [w * 0.82, h * 0.75],
    ];
    for (const [wx, wy] of wheels) {
      ctx.save();
      ctx.translate(wx, wy);
      ctx.scale(0.85, 1.55);
      const gw = ctx.createRadialGradient(0, 0, 4, 0, 0, 34);
      gw.addColorStop(0.0, 'rgba(2, 3, 6, 0.72)');
      gw.addColorStop(0.65, 'rgba(2, 3, 6, 0.30)');
      gw.addColorStop(1.0, 'rgba(2, 3, 6, 0.0)');
      ctx.fillStyle = gw;
      ctx.beginPath();
      ctx.arc(0, 0, 34, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private applyPBRSet(
    mat: THREE.MeshStandardMaterial,
    pbr: PBRMapSet,
    opts?: { roughness?: number; metalness?: number; normalScale?: number; envMapIntensity?: number }
  ): void {
    mat.color.set('#ffffff');
    mat.map = pbr.map;
    mat.normalMap = pbr.normalMap;
    mat.roughnessMap = pbr.roughnessMap;
    if (opts?.normalScale !== undefined) {
      mat.normalScale.set(opts.normalScale, opts.normalScale);
    }
    if (opts?.roughness !== undefined) mat.roughness = opts.roughness;
    if (opts?.metalness !== undefined) mat.metalness = opts.metalness;
    if (opts?.envMapIntensity !== undefined) mat.envMapIntensity = opts.envMapIntensity;
    if (pbr.emissiveMap) {
      mat.emissive.set('#ffffff');
      mat.emissiveMap = pbr.emissiveMap;
    }
    mat.needsUpdate = true;
  }

  async loadWorldAndCar(meta: TrackMeta): Promise<CarRig> {
    const loader = new GLTFLoader();
    const [trackGltf, lmGltf, cityGltf, propsGltf, carGltf] = await Promise.all([
      loader.loadAsync('./models/oulu_track.glb'),
      loader.loadAsync('./models/oulu_landmarks.glb'),
      loader.loadAsync('./models/oulu_city.glb'),
      loader.loadAsync('./models/oulu_props.glb'),
      loader.loadAsync('./models/porsche_911.glb'),
    ]);

    // Synthesize high-res procedural PBR atlases
    const asphaltPBR = this.createAsphaltPBR();
    const brickPBR = this.createBrickPBR();
    const timberPBR = this.createTimberPBR();
    const theatreConcretePBR = this.createTheatreConcretePBR();
    const copperDomePBR = this.createCopperDomePBR();
    const cobblePlazaPBR = this.createCobblePlazaPBR();
    const parkGrassPBR = this.createParkGrassPBR();
    const cathedralWallPBR = this.createStuccoPBR('#ecd596', 808);
    const cityHallWallPBR = this.createStuccoPBR('#d89d50', 909);
    const warmGlassPBR = this.createWarmGlassPBR();
    const woodDeckPBR = this.createWoodDeckPBR();
    const birchBarkPBR = this.createBirchBarkPBR();
    const foliageGreenPBR = this.createFoliagePBR(false);
    const foliageGoldPBR = this.createFoliagePBR(true);
    const nordicPavingPBR = this.createNordicPavingPBR();
    const cityGroundPBR = this.createCityGroundPBR();
    const graniteMasonryPBR = this.createGraniteMasonryPBR();
    const polishedGranitePBR = this.createPolishedGranitePBR();
    const barrierConcretePBR = this.createConcreteBarrierPBR();
    const standingSeamRoofPBR = this.createStandingSeamRoofPBR();

    const polishedRotuaariGraniteMat = new THREE.MeshStandardMaterial({
      name: 'Mat_RotuaariPolishedGranite',
      color: '#ffffff',
      map: polishedGranitePBR.map,
      normalMap: polishedGranitePBR.normalMap,
      normalScale: new THREE.Vector2(0.18, 0.18),
      roughnessMap: polishedGranitePBR.roughnessMap,
      roughness: 1.0,
      metalness: 0.06,
      envMapIntensity: 1.15,
    });

    const board100Tex = this.createBrakeBoardTexture('100', '#f7f5ee', '#0a0d14');
    const board50Tex = this.createBrakeBoardTexture('50', '#d92b16', '#ffffff');
    const gantryFasciaTex = this.createGantryFasciaTexture();
    const chevronTex = this.createChevronTexture();

    const facadeConfigs: Record<
      string,
      { base: string; trim: string; plinth: string; seed: number; modern: boolean }
    > = {
      Mat_Bldg_Ochre: { base: '#cca165', trim: '#efe7d6', plinth: '#666059', seed: 1, modern: false },
      Mat_Bldg_Terracotta: { base: '#9e523c', trim: '#e6dccb', plinth: '#5f5954', seed: 2, modern: false },
      Mat_Bldg_Cream: { base: '#d8ceb9', trim: '#f0eae0', plinth: '#68635d', seed: 3, modern: false },
      Mat_Bldg_NordicBlue: { base: '#697e92', trim: '#e6e8ea', plinth: '#5b6168', seed: 4, modern: false },
      Mat_Bldg_ModernGlass: { base: '#4c5e70', trim: '#8b959e', plinth: '#4a5460', seed: 5, modern: true },
    };

    const facadeCache = new Map<string, PBRMapSet>();
    // Key by Material instance (WeakSet), NEVER by material name string, so shared names across GLBs are all enhanced!
    const seenMaterials = new WeakSet<THREE.Material>();

    const enhanceMaterial = (std: THREE.MeshStandardMaterial): void => {
      if (!std || !std.name || seenMaterials.has(std)) return;
      seenMaterials.add(std);

      if (std.name === 'Mat_Asphalt') {
        this.applyPBRSet(std, asphaltPBR, { roughness: 1.0, metalness: 0.04, normalScale: 0.38, envMapIntensity: 0.92 });
      } else if (std.name === 'Mat_RoadLine' || std.name === 'Mat_Checkered' || std.name === 'Mat_CheckeredBlack') {
        // Prevent any distance z-fighting on road markings sitting 6-14mm above asphalt
        std.polygonOffset = true;
        std.polygonOffsetFactor = -1;
        std.polygonOffsetUnits = -2;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_BrakeBoard100') {
        std.color.set('#ffffff');
        std.map = board100Tex;
        std.emissive.set('#000000');
        std.emissiveIntensity = 0.0; // Clear Blender solid emissive so black "100" stays razor-crisp!
        std.roughness = 0.44;
        std.metalness = 0.0;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_BrakeBoard50') {
        std.color.set('#ffffff');
        std.map = board50Tex;
        std.emissive.set('#ffffff');
        std.emissiveMap = board50Tex;
        std.emissiveIntensity = 0.14;
        std.roughness = 0.44;
        std.metalness = 0.0;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_SignChevron') {
        std.color.set('#ffffff');
        std.map = chevronTex;
        std.emissive.set('#ffffff');
        std.emissiveMap = chevronTex;
        std.emissiveIntensity = 0.34;
        std.roughness = 0.38;
        std.metalness = 0.05;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_GantryFascia') {
        std.color.set('#ffffff');
        std.map = gantryFasciaTex;
        std.roughness = 0.45;
        std.metalness = 0.25;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_GantryLightGreen') {
        std.emissive.set('#28ff6a');
        std.emissiveIntensity = 2.4;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_GantryGlow') {
        std.emissive.set('#ff2a18');
        std.emissiveIntensity = 2.6;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_BrakeSkid') {
        std.roughness = 0.88;
        std.metalness = 0.0;
        std.transparent = true;
        std.opacity = 0.52;
        std.depthWrite = false;
        std.polygonOffset = true;
        std.polygonOffsetFactor = -1;
        std.polygonOffsetUnits = -2;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_CatchFence') {
        std.metalness = 0.72;
        std.roughness = 0.36;
        std.envMapIntensity = 1.2;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_WoodDeck') {
        this.applyPBRSet(std, woodDeckPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.85 });
      } else if (facadeConfigs[std.name]) {
        const cfg = facadeConfigs[std.name];
        let pbr = facadeCache.get(std.name);
        if (!pbr) {
          pbr = this.createFacadePBR(cfg.base, cfg.trim, cfg.plinth, cfg.seed, cfg.modern);
          facadeCache.set(std.name, pbr);
        }
        this.applyPBRSet(std, pbr, {
          roughness: 1.0,
          metalness: cfg.modern ? 0.52 : 0.06,
          normalScale: cfg.modern ? 0.46 : 0.50,
          envMapIntensity: cfg.modern ? 1.55 : 0.88,
        });
        std.emissive.set('#ffcf86');
        std.emissiveIntensity = cfg.modern ? 0.22 : 0.30;
        this.windowEmissiveMats.push({ mat: std, baseIntensity: cfg.modern ? 0.22 : 0.30 });
      } else if (std.name === 'Mat_WarmGlass') {
        this.applyPBRSet(std, warmGlassPBR, {
          roughness: 1.0,
          metalness: 0.26,
          normalScale: 0.28,
          envMapIntensity: 1.65,
        });
        std.emissive.set('#ffcf84');
        std.emissiveIntensity = 0.34;
        this.windowEmissiveMats.push({ mat: std, baseIntensity: 0.34 });
      } else if (std.name === 'Mat_MarketHallRed') {
        this.applyPBRSet(std, brickPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.85 });
      } else if (std.name === 'Mat_GranaryRed') {
        this.applyPBRSet(std, timberPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.90 });
      } else if (std.name === 'Mat_TheatreConcrete') {
        this.applyPBRSet(std, theatreConcretePBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.80 });
      } else if (std.name === 'Mat_CopperDome') {
        this.applyPBRSet(std, copperDomePBR, { roughness: 1.0, metalness: 0.42, normalScale: 0.95, envMapIntensity: 1.15 });
      } else if (std.name === 'Mat_CobblePlaza') {
        this.applyPBRSet(std, cobblePlazaPBR, { roughness: 1.0, metalness: 0.04, normalScale: 0.82, envMapIntensity: 0.72 });
      } else if (std.name === 'Mat_ParkGrass') {
        this.applyPBRSet(std, parkGrassPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.65, envMapIntensity: 0.48 });
      } else if (std.name === 'Mat_Pikisaari') {
        this.applyPBRSet(std, parkGrassPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.55, envMapIntensity: 0.45 });
        std.color.set('#b8c4a6'); // subtle boreal conifer-meadow tone on estuary islands
      } else if (std.name === 'Mat_Sidewalk') {
        this.applyPBRSet(std, nordicPavingPBR, { roughness: 1.0, metalness: 0.02, normalScale: 0.72, envMapIntensity: 0.62 });
      } else if (std.name === 'Mat_CityGround') {
        this.applyPBRSet(std, cityGroundPBR, { roughness: 1.0, metalness: 0.02, normalScale: 0.62, envMapIntensity: 0.55 });
      } else if (std.name === 'Mat_Seawall' || std.name === 'Mat_Granite') {
        this.applyPBRSet(std, graniteMasonryPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.70, envMapIntensity: 0.44 });
      } else if (std.name === 'Mat_GraniteCurb') {
        this.applyPBRSet(std, graniteMasonryPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.55, envMapIntensity: 0.34 });
      } else if (std.name === 'Mat_BarrierConcrete') {
        this.applyPBRSet(std, barrierConcretePBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.55, envMapIntensity: 0.34 });
      } else if (std.name === 'Mat_BarrierRail') {
        // Matte-satin galvanized Armco steel (eliminates sky-blue shadow reflection & blinding white grazing bloom!)
        std.color.set('#8f949c');
        std.roughness = 0.58;
        std.metalness = 0.48;
        std.envMapIntensity = 0.46;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_DarkRoof' || std.name === 'Mat_Bldg_Roof' || std.name === 'Mat_Bldg_RoofMetal') {
        this.applyPBRSet(std, standingSeamRoofPBR, {
          roughness: 1.0,
          metalness: std.name === 'Mat_Bldg_Roof' ? 0.14 : 0.34,
          normalScale: 0.75,
          envMapIntensity: 0.92,
        });
      } else if (std.name === 'Mat_KerbRed' || std.name === 'Mat_KerbWhite') {
        std.normalMap = barrierConcretePBR.normalMap;
        std.normalScale.set(0.28, 0.28);
        std.needsUpdate = true;
      } else if (std.name === 'Mat_CathedralWall') {
        this.applyPBRSet(std, cathedralWallPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.20 });
      } else if (std.name === 'Mat_CityHallOchre') {
        this.applyPBRSet(std, cityHallWallPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.30 });
      } else if (std.name === 'Mat_AutumnFoliage') {
        this.applyPBRSet(std, foliageGreenPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.22, envMapIntensity: 0.52 });
      } else if (std.name === 'Mat_AutumnFoliageGold') {
        this.applyPBRSet(std, foliageGoldPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.22, envMapIntensity: 0.52 });
      } else if (std.name === 'Mat_BirchTrunk') {
        this.applyPBRSet(std, birchBarkPBR, { roughness: 1.0, metalness: 0.0, normalScale: 0.85 });
      } else if (std.name === 'Mat_LampGlow') {
        this.lampGlowMat = std;
      } else if (std.name === 'Mat_GildedGold' || std.name === 'Mat_Bronze') {
        std.envMapIntensity = 1.45;
        std.needsUpdate = true;
      }
    };

    trackGltf.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        mesh.receiveShadow = true;
        mesh.castShadow =
          obj.name.includes('Gantry') ||
          obj.name.includes('Barrier') ||
          obj.name.includes('Grandstand') ||
          obj.name.includes('Braking') ||
          obj.name.includes('Chevron');
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) {
          enhanceMaterial(m as THREE.MeshStandardMaterial);
        }
      }
    });
    this.scene.add(trackGltf.scene);

    // Disable castShadow on flat terrain/ground/sidewalk/park/plaza/island meshes to eliminate 7.5 deg shadow acne & boost FPS!
    const groundMeshPattern = /Terrain|Ground|Sidewalk|Park|Plaza|Island|Pikisaari|Grass|Cobble|Deck/i;
    for (const root of [lmGltf.scene, cityGltf.scene]) {
      root.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const mesh = obj as THREE.Mesh;
          mesh.castShadow = !groundMeshPattern.test(mesh.name);
          mesh.receiveShadow = true;
          const isRotuaariBall =
            mesh.name.includes('RotuaariBall') || (mesh.parent?.name.includes('RotuaariBall') ?? false);
          if (Array.isArray(mesh.material)) {
            for (let i = 0; i < mesh.material.length; i++) {
              const std = mesh.material[i] as THREE.MeshStandardMaterial;
              if (isRotuaariBall && std?.name === 'Mat_Granite') {
                mesh.material[i] = polishedRotuaariGraniteMat;
              } else {
                enhanceMaterial(std);
              }
            }
          } else {
            const std = mesh.material as THREE.MeshStandardMaterial;
            if (isRotuaariBall && std?.name === 'Mat_Granite') {
              mesh.material = polishedRotuaariGraniteMat;
            } else {
              enhanceMaterial(std);
            }
          }
        }
      });
      this.scene.add(root);
    }

    // Enhance prop materials (lamp glow, silver-birch bark, dappled foliage canopies)
    propsGltf.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mats = Array.isArray((obj as THREE.Mesh).material)
          ? ((obj as THREE.Mesh).material as THREE.Material[])
          : [(obj as THREE.Mesh).material];
        for (const m of mats) {
          enhanceMaterial(m as THREE.MeshStandardMaterial);
        }
      }
    });

    this.spawnInstancedProps(propsGltf.scene, 'Prop_Tree', meta.props.trees, true);
    this.spawnInstancedProps(propsGltf.scene, 'Prop_Lamp', meta.props.lamps, false);
    this.spawnInstancedProps(propsGltf.scene, 'Prop_Bollard', meta.props.bollards, false);

    // Winter snow cover for the whole world (not the cars): patched once, toggled by a uniform.
    for (const root of [trackGltf.scene, lmGltf.scene, cityGltf.scene, propsGltf.scene]) {
      patchWorldForSnow(root, this.snowUniforms);
    }
    this.scene.add(this.snowfall.points);

    // Porsche 911 GT3 Rig
    const carRoot = new THREE.Group();
    const bodyGroup = new THREE.Group();
    bodyGroup.name = 'CarBodyGroup';
    carRoot.add(bodyGroup);

    const wheels: CarRig['wheels'] = { fl: null, fr: null, rl: null, rr: null };
    let paintMat: THREE.MeshStandardMaterial | null = null;
    let taillightMat: THREE.MeshStandardMaterial | null = null;

    const topChildren = [...carGltf.scene.children];
    for (const child of topChildren) {
      if (child.name === 'Wheel_FL') {
        child.rotation.order = 'YXZ';
        wheels.fl = child;
        carRoot.add(child);
      } else if (child.name === 'Wheel_FR') {
        child.rotation.order = 'YXZ';
        wheels.fr = child;
        carRoot.add(child);
      } else if (child.name === 'Wheel_RL') {
        child.rotation.order = 'YXZ';
        wheels.rl = child;
        carRoot.add(child);
      } else if (child.name === 'Wheel_RR') {
        child.rotation.order = 'YXZ';
        wheels.rr = child;
        carRoot.add(child);
      } else {
        bodyGroup.add(child);
      }
    }

    this.brakeRotorMats.length = 0;
    carRoot.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) {
          const std = m as THREE.MeshStandardMaterial;
          if (std.name === 'Mat_CarPaint') {
            paintMat = std;
            std.color.set('#c40c26'); // Deep showroom Porsche Guards Red
            std.roughness = 0.13;
            std.metalness = 0.26;
            std.envMapIntensity = 1.25;
            if ((std as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) {
              const phys = std as THREE.MeshPhysicalMaterial;
              phys.clearcoat = 1.0;
              phys.clearcoatRoughness = 0.03;
              phys.reflectivity = 0.95;
            }
            std.needsUpdate = true;
          } else if (std.name === 'Mat_Taillight') {
            taillightMat = std;
          } else if (std.name === 'Mat_HeadlightDRL' || std.name === 'Mat_Headlight') {
            std.emissive.set('#fff4dc');
            std.emissiveIntensity = 2.6;
            if (!this.headlightMats.includes(std)) this.headlightMats.push(std);
            std.needsUpdate = true;
          } else if (std.name === 'Mat_HeadlightGlass') {
            std.transparent = true;
            std.opacity = 0.20;
            std.depthWrite = false;
            std.roughness = 0.02;
            std.metalness = 0.05;
            std.envMapIntensity = 2.1;
            std.needsUpdate = true;
          } else if (std.name === 'Mat_Glass') {
            // Glossy dark-tinted reflective Porsche automotive glass (never matte beige)
            std.color.set('#05080f');
            std.roughness = 0.03;
            std.metalness = 0.10;
            std.envMapIntensity = 2.0;
            if ((std as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) {
              const phys = std as THREE.MeshPhysicalMaterial;
              phys.clearcoat = 1.0;
              phys.clearcoatRoughness = 0.02;
              phys.reflectivity = 1.0;
              phys.ior = 1.52;
            }
            std.needsUpdate = true;
          } else if (std.name === 'Mat_BrakeRotor') {
            std.envMapIntensity = 1.35;
            if (!this.brakeRotorMats.includes(std)) {
              this.brakeRotorMats.push(std);
            }
            std.needsUpdate = true;
          } else if (std.name === 'Mat_Chrome' || std.name === 'Mat_Rim' || std.name === 'Mat_Wheel') {
            std.envMapIntensity = 1.45;
            std.needsUpdate = true;
          } else if (std.name === 'Mat_CaliperYellow' || std.name === 'Mat_CenterLockRed') {
            std.envMapIntensity = 1.2;
            std.needsUpdate = true;
          } else if (std.name === 'Mat_Carbon') {
            std.roughness = 0.30;
            std.envMapIntensity = 1.1;
            std.needsUpdate = true;
          } else if (std.name === 'Mat_Tire') {
            std.roughness = 0.86;
            std.envMapIntensity = 0.35;
            std.needsUpdate = true;
          }
        }
      }
    });

    // Subtle dark AO contact-shadow quad under chassis & 4 tires so Porsche 911 sits firmly planted on asphalt
    const contactShadowGeo = new THREE.PlaneGeometry(2.38, 4.92);
    contactShadowGeo.rotateX(-Math.PI / 2);
    const contactShadowMat = new THREE.MeshBasicMaterial({
      map: this.createContactShadowTexture(),
      transparent: true,
      depthWrite: false,
      opacity: 0.84,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    const contactShadow = new THREE.Mesh(contactShadowGeo, contactShadowMat);
    contactShadow.name = 'CarContactShadow';
    contactShadow.userData.isContactShadow = true;
    contactShadow.position.set(0, 0.025, 0);
    contactShadow.castShadow = false;
    contactShadow.receiveShadow = false;
    contactShadow.renderOrder = 1;
    carRoot.add(contactShadow);

    const headLight = new THREE.SpotLight('#ffdfb0', 14.0, 52, Math.PI / 5.2, 0.55, 1.4);
    headLight.position.set(0, 0.72, -1.9);
    headLight.target.position.set(0, 0.0, -24.0);
    headLight.castShadow = false;
    bodyGroup.add(headLight);
    bodyGroup.add(headLight.target);
    this.playerHeadLight = headLight;

    this.scene.add(carRoot);
    this.carRig = { root: carRoot, bodyGroup, wheels, paintMat, taillightMat };
    this.setSunElevationDeg(this.sunElevationDeg, false);
    return this.carRig;
  }

  private spawnInstancedProps(
    propsScene: THREE.Object3D,
    propName: string,
    instances: PropInstanceMeta[],
    castShadow: boolean
  ): void {
    const template = propsScene.getObjectByName(propName);
    if (!template || instances.length === 0) return;

    const meshes: THREE.Mesh[] = [];
    template.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) meshes.push(obj as THREE.Mesh);
    });

    const dummy = new THREE.Object3D();
    for (const srcMesh of meshes) {
      const inst = new THREE.InstancedMesh(srcMesh.geometry, srcMesh.material, instances.length);
      inst.castShadow = castShadow;
      inst.receiveShadow = true;
      for (let i = 0; i < instances.length; i++) {
        const item = instances[i];
        dummy.position.set(item.pos[0], item.pos[1], item.pos[2]);
        dummy.rotation.set(0, item.yaw, 0);
        dummy.scale.setScalar(item.scale);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
      }
      inst.instanceMatrix.needsUpdate = true;
      this.scene.add(inst);
    }
  }

  /** First loaded world material with this name (e.g. 'Mat_Asphalt'), so add-on scenery can match the city. */
  findMaterial(name: string): THREE.MeshStandardMaterial | null {
    let found: THREE.MeshStandardMaterial | null = null;
    this.scene.traverse((obj) => {
      if (found) return;
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        if (m.name === name && (m as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
          found = m as THREE.MeshStandardMaterial;
          return;
        }
      }
    });
    return found;
  }

  setPaint(paint: CarPaint): void {
    if (this.carRig?.paintMat) applyCarPaint(this.carRig.paintMat, paint);
  }

  setPaintColor(hex: string): void {
    if (this.carRig?.paintMat) {
      this.carRig.paintMat.color.set(hex);
      this.carRig.paintMat.needsUpdate = true;
    }
  }

  updateEnvironment(timeSec: number, focusPos: THREE.Vector3, braking: boolean): void {
    const dt = this.lastEnvTimeSec < 0 ? 0.016 : THREE.MathUtils.clamp(timeSec - this.lastEnvTimeSec, 0.001, 0.05);
    this.lastEnvTimeSec = timeSec;

    if (this.skyUniforms) {
      this.skyUniforms.uTime.value = timeSec;
    }
    if (this.waterUniforms) {
      this.waterUniforms.uTime.value = timeSec;
    }
    this.snowfall.update(timeSec, this.camera, this.renderer.domElement.height);

    const keyDir = this.keyLightDir;
    // Snap directional shadow camera strictly in light-space texel increments to prevent shadow edge shimmer
    const texelSize = (76 * 2) / 2048;
    this.tmpLightRight.crossVectors(this.tmpWorldUp, keyDir).normalize();
    this.tmpLightUp.crossVectors(keyDir, this.tmpLightRight).normalize();

    const uCoord = Math.round(focusPos.dot(this.tmpLightRight) / texelSize) * texelSize;
    const vCoord = Math.round(focusPos.dot(this.tmpLightUp) / texelSize) * texelSize;
    const wCoord = focusPos.dot(keyDir);

    const tx =
      this.tmpLightRight.x * uCoord +
      this.tmpLightUp.x * vCoord +
      keyDir.x * wCoord;
    const ty =
      this.tmpLightRight.y * uCoord +
      this.tmpLightUp.y * vCoord +
      keyDir.y * wCoord;
    const tz =
      this.tmpLightRight.z * uCoord +
      this.tmpLightUp.z * vCoord +
      keyDir.z * wCoord;

    this.sunLight.target.position.set(tx, ty, tz);
    this.sunLight.position.set(
      tx + keyDir.x * 130,
      ty + keyDir.y * 130,
      tz + keyDir.z * 130
    );

    if (this.carRig?.taillightMat) {
      this.carRig.taillightMat.emissive.set('#ff0a12');
      this.carRig.taillightMat.emissiveIntensity = taillightIntensity(braking, this.nightMode);
    }

    // Drive authentic glowing 3D GT3 carbon-ceramic brake rotors under heavy braking (concept_03)
    const heatDelta = braking ? 2.4 : -0.95;
    this.brakeRotorHeat = THREE.MathUtils.clamp(this.brakeRotorHeat + heatDelta * dt, 0, 1);
    for (const rotorMat of this.brakeRotorMats) {
      if (this.brakeRotorHeat > 0.02) {
        rotorMat.emissive.setRGB(
          1.0,
          THREE.MathUtils.lerp(0.16, 0.44, this.brakeRotorHeat),
          THREE.MathUtils.lerp(0.02, 0.08, this.brakeRotorHeat)
        );
        rotorMat.emissiveIntensity = this.brakeRotorHeat * 3.0;
      } else {
        rotorMat.emissiveIntensity = 0.0;
      }
    }
  }

  resize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const pr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h);
    this.composer.setPixelRatio(pr);
    this.composer.setSize(w, h);
    this.bloomPass.resolution.set(Math.max(1, Math.floor(w * 0.5)), Math.max(1, Math.floor(h * 0.5)));
  }

  render(): void {
    // Keep sky dome, water skirt & sun glare centered on camera so horizon, sun disc & water glitter align 100% everywhere!
    if (this.skyMesh) {
      this.skyMesh.position.copy(this.camera.position);
    }
    if (this.waterMesh) {
      this.waterMesh.position.set(this.camera.position.x, 0.0, this.camera.position.z);
    }
    if (this.sunGlareSprite) {
      this.sunGlareSprite.position.copy(this.camera.position).addScaledVector(this.sunDir, 1950);
    }

    // Cleanly hide GhostCar in Photo Mode (Photo Free / setPhotoCam uses FOV 52..54 vs driving 59..78)
    const hideGhosts = this.camera.fov <= 55.5;
    const hiddenGhosts: THREE.Object3D[] = [];
    if (hideGhosts) {
      for (const child of this.scene.children) {
        if (child.userData?.isGhostCar && child.visible) {
          child.visible = false;
          hiddenGhosts.push(child);
        }
      }
    }

    this.composer.render();

    for (const g of hiddenGhosts) {
      g.visible = true;
    }
  }
}
