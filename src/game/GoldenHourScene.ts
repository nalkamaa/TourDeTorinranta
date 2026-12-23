import type { CarPaint, PaintFinish } from './Garage';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { PropInstanceMeta, TrackMeta } from './TrackSpline';
import { taillightIntensity } from './CarLights';
import { createSkyDome, createSkyUniforms, loadSkyMap, SkyUniforms } from './render/EveningSky';
import { PostPipeline } from './render/PostPipeline';
import { Water } from './render/Water';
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

  private readonly post: PostPipeline;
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

  private readonly skyUniforms: SkyUniforms;
  private readonly skyMesh: THREE.Mesh;
  private readonly skyEnvBake: { value: number };
  private readonly water: Water;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private pmremRebakeTimer: number | null = null;
  private lastRenderMs = 0;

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
    // The street is drawn into an HDR target and finished by PostPipeline; the garage draws straight to the canvas.
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    const pr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.maxAnisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());

    this.scene = new THREE.Scene();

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

    this.skyUniforms = createSkyUniforms(this.sunDir, this.moonDir);
    const dome = createSkyDome(this.skyUniforms);
    this.skyMesh = dome.mesh;
    this.skyEnvBake = dome.envBake;
    this.scene.add(this.skyMesh);
    this.water = new Water(this.skyUniforms);
    this.scene.add(this.water.mesh);

    this.post = new PostPipeline(this.renderer, this.scene, this.camera, this.skyUniforms);
    this.applySize();
    this.setSunElevationDeg(7.5, false);
  }

  get lastDrawCalls(): number {
    return this.post.lastDrawCalls;
  }

  get lastTriangles(): number {
    return this.post.lastTriangles;
  }

  /** Re-render the sky into the reflection map that lights every material. */
  private bakePMREMEnvironment(): void {
    this.skyEnvBake.value = 1;
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const envScene = new THREE.Scene();
    const dome = new THREE.Mesh(this.skyMesh.geometry, this.skyMesh.material);
    dome.scale.setScalar(0.05);
    envScene.add(dome);
    const nextRT = pmrem.fromScene(envScene, 0.0, 0.1, 100);
    this.skyEnvBake.value = 0;
    this.envRT?.dispose();
    this.envRT = nextRT;
    this.scene.environment = nextRT.texture;
    pmrem.dispose();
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

    this.skyUniforms.uSunDir.value.copy(this.sunDir);
    this.skyUniforms.uSunElev.value = this.sunElevationDeg;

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
    this.skyUniforms.uNight.value = night ? 1 : 0;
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
    this.water.uniforms.uWinter.value = winter ? 1 : 0;
    this.snowfall.setVisible(winter);
    this.setSunElevationDeg(this.sunElevationDeg, false);
  }

  /** Winter look on top of the time of day: snow bounce light from below, flake tint, ice lighting. */
  private applyWeatherOverrides(): void {
    const night = this.nightMode;
    this.snowUniforms.uSnowNight.value = night ? 1 : 0;
    const k = this.sunLight.color;
    const ki = this.sunLight.intensity;
    this.water.uniforms.uKeyCol.value.set(k.r * ki, k.g * ki, k.b * ki);
    const h = this.hemiLight.color;
    const hi = this.hemiLight.intensity * 1.25;
    this.water.uniforms.uHemiCol.value.set(h.r * hi, h.g * hi, h.b * hi);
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
    if (this.playerHeadLight) this.playerHeadLight.visible = !night;
    for (const mat of this.headlightMats) mat.emissiveIntensity = night ? 7.0 : 2.6;
    const post = this.post.settings;
    post.bloomStrength = night ? 0.16 : 0.10;
    post.bloomThreshold = night ? 0.98 : 1.3;
    post.exposure = night ? 1.12 : 1.0;
    post.warmth = night ? 0 : 1;
    post.hazeDensity = night ? 1 / 2600 : 1 / 1700;
    if (!night) return;

    this.sunLight.color.setRGB(0.56, 0.66, 0.96);
    this.sunLight.intensity = 0.42;
    this.hemiLight.color.setRGB(0.18, 0.22, 0.36);
    this.hemiLight.groundColor.setRGB(0.030, 0.024, 0.020);
    this.hemiLight.intensity = 0.42;
    this.scene.environmentIntensity = NIGHT_ENV_INTENSITY;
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
      loadSkyMap(this.skyUniforms),
    ]);
    this.bakePMREMEnvironment();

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

    this.skyUniforms.uSkyTime.value = timeSec;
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
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.applySize();
  }

  private applySize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const pr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h);
    this.post.setSize(w * pr, h * pr);
    this.water.setSize(w * pr, h * pr);
  }

  /** Car roots the shutter blur keeps sharp (player and rivals). */
  readonly sharpCars: THREE.Object3D[] = [];

  render(): void {
    const nowMs = performance.now();
    const dt = THREE.MathUtils.clamp((nowMs - this.lastRenderMs) / 1000, 1 / 240, 0.1);
    this.lastRenderMs = nowMs;

    this.skyMesh.position.copy(this.camera.position);
    this.water.mesh.position.set(this.camera.position.x, 0.0, this.camera.position.z);

    // Cleanly hide GhostCar in Photo Mode (Photo Free / setPhotoCam uses FOV 52..54 vs driving 59..78)
    const hiddenGhosts: THREE.Object3D[] = [];
    if (this.camera.fov <= 55.5) {
      for (const child of this.scene.children) {
        if (child.userData?.isGhostCar && child.visible) {
          child.visible = false;
          hiddenGhosts.push(child);
        }
      }
    }

    this.water.renderMirror(this.renderer, this.scene, this.camera, [this.skyMesh, this.snowfall.points], dt);
    this.post.render(dt, this.sharpCars.filter((c) => c.visible));

    for (const g of hiddenGhosts) {
      g.visible = true;
    }
  }
}
