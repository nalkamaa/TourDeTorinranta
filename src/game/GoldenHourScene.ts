import type { CarPaint, PaintFinish } from './Garage';
import * as THREE from 'three';
import { SurfaceLibrary, applySurface, makeRaceLineTexture } from './render/Surfaces';
import { StreetLife, createBannerAtlas, createNettingTexture } from './render/StreetLife';
import { QUALITY_LEVELS, QualityGovernor } from './render/QualityGovernor';
import { bakeStreetField } from './render/StreetField';
import { Vegetation } from './render/Vegetation';
import { WorldMaterials } from './render/WorldMaterials';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { PropInstanceMeta, TrackMeta } from './TrackSpline';
import { taillightIntensity } from './CarLights';
import { createSkyDome, createSkyUniforms, loadSkyMap, SkyUniforms } from './render/EveningSky';
import { PostPipeline } from './render/PostPipeline';
import { Water } from './render/Water';
import { SnowKind, Snowfall, SnowUniforms, createSnowUniforms, patchMaterialForSnow, patchWorldForSnow } from './WinterScene';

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
  private vegetation: Vegetation | null = null;
  private readonly quality = new QualityGovernor();
  private streetLife: StreetLife | null = null;
  private world: WorldMaterials | null = null;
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
    const pr = Math.min(window.devicePixelRatio || 1, QUALITY_LEVELS[this.quality.level].maxPixelRatio);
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
    this.scene.environmentIntensity = THREE.MathUtils.lerp(1.15, 1.6, dayFrac);

    // Modulate warm interior window lights (refined & tasteful, never neon orange or white blowout)
    const duskBoost = THREE.MathUtils.lerp(1.25, 0.12, dayFrac);
    for (const item of this.windowEmissiveMats) {
      item.mat.emissiveIntensity = Math.min(0.48, item.baseIntensity * duskBoost);
    }
    if (this.lampGlowMat) {
      this.lampGlowMat.emissiveIntensity = THREE.MathUtils.lerp(2.8, 0.45, dayFrac);
    }

    const facade = this.world?.facade;
    if (facade) {
      facade.uLit.value = this.nightMode ? 0.42 : THREE.MathUtils.lerp(0.36, 0.2, dayFrac);
      facade.uLitGain.value = this.nightMode ? 0.62 : THREE.MathUtils.lerp(0.75, 0.55, dayFrac);
      facade.uRoomDay.value = this.nightMode ? 0.03 : THREE.MathUtils.lerp(0.25, 0.8, dayFrac);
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

  /** Direction towards the sun or the moon. */
  keyLightDirection(): THREE.Vector3 {
    return this.keyLightDir;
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
    post.exposure = night ? 1.25 : 1.0;
    post.warmth = night ? 0 : 1;
    post.hazeDensity = night ? 1 / 2600 : 1 / 1700;
    if (!night) return;

    this.sunLight.color.setRGB(0.56, 0.66, 0.96);
    this.sunLight.intensity = 0.6;
    this.hemiLight.color.setRGB(0.18, 0.22, 0.36);
    this.hemiLight.groundColor.setRGB(0.030, 0.024, 0.020);
    this.hemiLight.intensity = 0.8;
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
    // Covers 3.2 x 5.9 m around the car.
    const w = 256;
    const h = 472;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d')!;
    const m = w / 3.2;
    const patch = (x: number, z: number, sx: number, sz: number, r: number, blur: number, alpha: number) => {
      ctx.filter = `blur(${blur * m}px)`;
      ctx.fillStyle = `rgba(5, 6, 9, ${alpha})`;
      ctx.beginPath();
      ctx.roundRect(w / 2 + (x - sx / 2) * m, h / 2 + (z - sz / 2) * m, sx * m, sz * m, r * m);
      ctx.fill();
    };
    // Sky light cut off around the car, then the deep dark under the floor, then the tyres on the ground.
    patch(0, 0, 1.95, 4.6, 0.5, 0.26, 0.62);
    patch(0, 0.02, 1.66, 4.3, 0.4, 0.09, 0.8);
    for (const x of [-0.79, 0.79]) for (const z of [-1.25, 1.22]) patch(x, z, 0.34, 0.5, 0.1, 0.05, 0.85);
    ctx.filter = 'none';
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
    const textures = new THREE.TextureLoader();
    const surfaces = new SurfaceLibrary();
    const [trackGltf, lmGltf, cityGltf, propsGltf, carGltf, lifeGltf, treesGltf, leafMap, leafNormal] = await Promise.all([
      loader.loadAsync('./models/oulu_track.glb'),
      loader.loadAsync('./models/oulu_landmarks.glb'),
      loader.loadAsync('./models/oulu_city.glb'),
      loader.loadAsync('./models/oulu_props.glb'),
      loader.loadAsync('./models/porsche_911.glb'),
      loader.loadAsync('./models/oulu_life.glb'),
      loader.loadAsync('./models/oulu_trees.glb'),
      textures.loadAsync('./textures/foliage_col.webp'),
      textures.loadAsync('./textures/foliage_nor.webp'),
      surfaces.load(this.maxAnisotropy),
      loadSkyMap(this.skyUniforms),
    ]);
    this.bakePMREMEnvironment();

    // Synthesize high-res procedural PBR atlases
    const copperDomePBR = this.createCopperDomePBR();
    const warmGlassPBR = this.createWarmGlassPBR();
    const birchBarkPBR = this.createBirchBarkPBR();
    const polishedGranitePBR = this.createPolishedGranitePBR();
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

    const world = new WorldMaterials(surfaces, meta.totalLength, this.maxAnisotropy, bakeStreetField(meta.points));
    this.world = world;
    // Key by Material instance (WeakSet), NEVER by material name string, so shared names across GLBs are all enhanced!
    const seenMaterials = new WeakSet<THREE.Material>();

    const enhanceMaterial = (std: THREE.MeshStandardMaterial): void => {
      if (!std || !std.name || seenMaterials.has(std)) return;
      seenMaterials.add(std);

      if (world.apply(std)) return;
      if (std.name === 'Mat_RoadLine' || std.name === 'Mat_Checkered' || std.name === 'Mat_CheckeredBlack') {
        // Prevent any distance z-fighting on road markings sitting 6-14mm above asphalt
        std.polygonOffset = true;
        std.polygonOffsetFactor = -1;
        std.polygonOffsetUnits = -2;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_BarrierBanner') {
        std.color.set('#ffffff');
        std.map = createBannerAtlas(this.maxAnisotropy);
        std.needsUpdate = true;
      } else if (std.name === 'Mat_FenceMesh') {
        std.color.set('#8a8f94');
        std.map = createNettingTexture(this.maxAnisotropy);
        std.transparent = true;
        std.depthWrite = false;
        std.side = THREE.DoubleSide;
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
      } else if (std.name === 'Mat_CopperDome') {
        this.applyPBRSet(std, copperDomePBR, { roughness: 1.0, metalness: 0.42, normalScale: 0.95, envMapIntensity: 1.15 });
      } else if (std.name === 'Mat_BarrierRail') {
        // Matte-satin galvanized Armco steel (eliminates sky-blue shadow reflection & blinding white grazing bloom!)
        std.color.set('#8b8c8c');
        std.roughness = 0.62;
        std.metalness = 0.12;
        std.envMapIntensity = 0.4;
        std.needsUpdate = true;
      } else if (std.name === 'Mat_DarkRoof' || std.name === 'Mat_Bldg_Roof' || std.name === 'Mat_Bldg_RoofMetal') {
        this.applyPBRSet(std, standingSeamRoofPBR, {
          roughness: 1.0,
          metalness: std.name === 'Mat_Bldg_Roof' ? 0.14 : 0.34,
          normalScale: 0.75,
          envMapIntensity: 0.92,
        });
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
        // The road shader draws the tyre marks along the real racing line instead.
        mesh.visible = !obj.name.startsWith('Track_BrakingSkids');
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

    leafMap.colorSpace = THREE.SRGBColorSpace;
    for (const t of [leafMap, leafNormal]) {
      t.flipY = false;
      t.anisotropy = this.maxAnisotropy;
    }
    const birchBark = new THREE.MeshStandardMaterial({ name: 'Mat_BirchTrunk' });
    this.applyPBRSet(birchBark, birchBarkPBR, { roughness: 1, metalness: 0, normalScale: 0.85 });
    const brownBark = new THREE.MeshStandardMaterial({ name: 'Mat_Bark' });
    applySurface(brownBark, surfaces.get('rubble'), { repeat: [1, 0.35], color: '#4a3d31', normal: 1.2, macro: 0, key: 'bark' });
    this.vegetation = new Vegetation(treesGltf, meta.props.trees, leafMap, leafNormal, birchBark, brownBark, this.snowUniforms);
    this.scene.add(this.vegetation.group);
    this.streetLife = new StreetLife(lifeGltf, meta.props, this.maxAnisotropy);
    this.scene.add(this.streetLife.group);
    this.spawnInstancedProps(propsGltf.scene, 'Prop_Lamp', meta.props.lamps, false);
    this.spawnInstancedProps(propsGltf.scene, 'Prop_Bollard', meta.props.bollards, false);

    // Winter snow cover for the whole world (not the cars): patched once, toggled by a uniform.
    for (const root of [trackGltf.scene, lmGltf.scene, cityGltf.scene, propsGltf.scene, this.streetLife.group]) {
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
            std.color.set('#303134');
            std.roughness = 0.78;
            std.envMapIntensity = 0.7;
            std.needsUpdate = true;
          }
        }
      }
    });

    // Subtle dark AO contact-shadow quad under chassis & 4 tires so Porsche 911 sits firmly planted on asphalt
    const contactShadowGeo = new THREE.PlaneGeometry(3.2, 5.9);
    contactShadowGeo.rotateX(-Math.PI / 2);
    const contactShadowMat = new THREE.MeshBasicMaterial({
      map: this.createContactShadowTexture(),
      transparent: true,
      depthWrite: false,
      opacity: 0.92,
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

  /** Darken the road along the line the cars actually drive. */
  setRacingLine(lateral: number[], curvature: number[]): void {
    if (!this.world) return;
    this.world.road.uRaceLine.value = makeRaceLineTexture(lateral, curvature);
    this.world.road.uUseLine.value = 1;
  }

  /** Asphalt without the street circuit's racing line, for the drift arena. */
  createArenaAsphalt(): THREE.MeshStandardMaterial {
    const mat = new THREE.MeshStandardMaterial({ name: 'Mat_ArenaAsphalt' });
    this.world?.apply(mat);
    patchMaterialForSnow(mat, this.snowUniforms, SnowKind.Road);
    return mat;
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
    this.vegetation?.update(timeSec, this.camera.position);
    this.streetLife?.update(timeSec, this.camera.position);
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

  /** Lightens the picture if the computer cannot keep up. Call once per drawn frame while driving. */
  watchFrameRate(dtSec: number): void {
    if (!this.quality.sample(dtSec)) return;
    const q = QUALITY_LEVELS[this.quality.level];
    this.post.ambientOcclusion = q.ambientOcclusion;
    this.post.motionBlur = q.motionBlur;
    this.water.reflections = q.waterMirror;
    this.resize();
  }

  resize(): void {
    this.camera.aspect = window.innerWidth / window.innerHeight;
    this.camera.updateProjectionMatrix();
    this.applySize();
  }

  private applySize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const pr = Math.min(window.devicePixelRatio || 1, QUALITY_LEVELS[this.quality.level].maxPixelRatio);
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
