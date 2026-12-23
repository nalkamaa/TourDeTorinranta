import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { SKY_GLSL, SkyUniforms } from './EveningSky';

/** Cars that stay sharp while the street streaks past (player + rivals). */
const MAX_SHARP_CARS = 7;
const BLOOM_LEVELS = 5;

const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const DEPTH_GLSL = /* glsl */ `
uniform sampler2D uDepth;
uniform vec2 uNearFar;
uniform mat4 uInvProj;
float viewZ(float d) {
  return (uNearFar.x * uNearFar.y) / ((uNearFar.y - uNearFar.x) * d - uNearFar.y);
}
vec3 viewPos(vec2 uv, float d) {
  vec4 p = uInvProj * vec4(vec3(uv, d) * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}
`;

export interface PostSettings {
  exposure: number;
  bloomStrength: number;
  bloomThreshold: number;
  /** Air perspective: 1 / metres. */
  hazeDensity: number;
  /** 0 = night grade, 1 = evening grade. */
  warmth: number;
  shafts: number;
}

/**
 * Draws the scene in HDR and finishes it like a camera would: contact shadows in corners, air perspective
 * taken from the sky itself, sun shafts, lens bloom, shutter blur at speed and a film-like tone curve.
 */
export class PostPipeline {
  readonly settings: PostSettings = { exposure: 1, bloomStrength: 0.2, bloomThreshold: 1.1, hazeDensity: 1 / 1500, warmth: 1, shafts: 1 };
  ambientOcclusion = true;
  motionBlur = true;
  lastDrawCalls = 0;
  private autoGain = 1;
  lastTriangles = 0;

  private readonly sceneRT: THREE.WebGLRenderTarget;
  private readonly aoRT: THREE.WebGLRenderTarget;
  private readonly aoBlurRT: THREE.WebGLRenderTarget;
  private readonly shaftRT: THREE.WebGLRenderTarget;
  private readonly bloomRT: THREE.WebGLRenderTarget[] = [];

  private readonly quad = new FullScreenQuad();
  private readonly aoMat: THREE.ShaderMaterial;
  private readonly aoBlurMat: THREE.ShaderMaterial;
  private readonly shaftMat: THREE.ShaderMaterial;
  private readonly downMat: THREE.ShaderMaterial;
  private readonly upMat: THREE.ShaderMaterial;
  private readonly finalMat: THREE.ShaderMaterial;

  private readonly prevViewProj = new THREE.Matrix4();
  private readonly viewProj = new THREE.Matrix4();
  private readonly tmpV = new THREE.Vector3();
  private readonly tmpV2 = new THREE.Vector3();
  private readonly prevCam = new THREE.Vector3();
  private hasHistory = false;
  private readonly white: THREE.DataTexture;
  private readonly black: THREE.DataTexture;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly sky: SkyUniforms,
    samples = 4
  ) {
    const depth = new THREE.DepthTexture(4, 4, THREE.UnsignedIntType);
    this.sceneRT = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples, depthTexture: depth });
    const plain = { depthBuffer: false, type: THREE.UnsignedByteType, format: THREE.RGBAFormat };
    this.aoRT = new THREE.WebGLRenderTarget(4, 4, { ...plain, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    this.aoBlurRT = new THREE.WebGLRenderTarget(4, 4, plain);
    this.shaftRT = new THREE.WebGLRenderTarget(4, 4, { depthBuffer: false, type: THREE.HalfFloatType });
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      this.bloomRT.push(new THREE.WebGLRenderTarget(4, 4, { depthBuffer: false, type: THREE.HalfFloatType }));
    }
    this.white = solid(255);
    this.black = solid(0);

    const depthUniforms = () => ({
      uDepth: { value: depth },
      uNearFar: { value: new THREE.Vector2(0.3, 3400) },
      uInvProj: { value: new THREE.Matrix4() },
    });

    this.aoMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: { ...depthUniforms(), uTexel: { value: new THREE.Vector2() }, uProjScale: { value: 1 } },
      vertexShader: FS_VERT,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform vec2 uTexel;
        uniform float uProjScale;
        ${DEPTH_GLSL}
        vec3 posAt(vec2 uv) { return viewPos(uv, texture2D(uDepth, uv).x); }
        void main() {
          float d = texture2D(uDepth, vUv).x;
          if (d >= 0.99999) { gl_FragColor = vec4(1.0); return; }
          vec3 p = viewPos(vUv, d);
          float dist = -p.z;
          float fade = 1.0 - smoothstep(70.0, 140.0, dist);
          if (fade <= 0.0) { gl_FragColor = vec4(1.0); return; }
          // Normal from the nearer neighbour on each axis, so edges stay clean.
          vec3 r = posAt(vUv + vec2(uTexel.x, 0.0)) - p;
          vec3 l = p - posAt(vUv - vec2(uTexel.x, 0.0));
          vec3 t = posAt(vUv + vec2(0.0, uTexel.y)) - p;
          vec3 b = p - posAt(vUv - vec2(0.0, uTexel.y));
          vec3 dx = abs(r.z) < abs(l.z) ? r : l;
          vec3 dy = abs(t.z) < abs(b.z) ? t : b;
          vec3 n = normalize(cross(dx, dy));
          // 4x4 rotated pattern; the blur pass averages exactly one tile.
          ivec2 c = ivec2(gl_FragCoord.xy) & 3;
          float k = float((c.x * 5 + c.y * 7 + (c.x ^ c.y) * 3) & 15) / 16.0;
          float j = float((c.x * 3 + c.y * 11 + (c.x & c.y) * 5) & 15) / 16.0;
          float occ = 0.0;
          float wsum = 0.0;
          for (int ring = 0; ring < 2; ring++) {
            float radius = ring == 0 ? 0.45 : 1.9;
            float px = clamp(radius * uProjScale / dist, 3.0, 90.0);
            for (int i = 0; i < 6; i++) {
              float a = (float(i) + k) * 1.0472 + float(ring) * 0.5;
              float rr = (0.25 + 0.75 * fract(j + float(i) * 0.618)) * px;
              vec3 s = posAt(vUv + vec2(cos(a), sin(a)) * rr * uTexel) - p;
              float len = length(s);
              float cosA = dot(s, n) / max(len, 1e-4) - 0.06 - dist * 0.0009;
              float w = 1.0 / (1.0 + pow(len / (radius * 1.3), 4.0));
              occ += max(cosA, 0.0) * w;
              wsum += 1.0;
            }
          }
          float ao = 1.0 - occ / wsum * 2.1;
          gl_FragColor = vec4(mix(1.0, clamp(ao, 0.0, 1.0), fade));
        }
      `,
    });

    this.aoBlurMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: { ...depthUniforms(), uTex: { value: this.aoRT.texture }, uTexel: { value: new THREE.Vector2() } },
      vertexShader: FS_VERT,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform sampler2D uTex;
        uniform vec2 uTexel;
        ${DEPTH_GLSL}
        void main() {
          float z0 = viewZ(texture2D(uDepth, vUv).x);
          float sum = 0.0;
          float w = 0.0;
          for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
            vec2 uv = vUv + (vec2(float(x), float(y)) - 1.5) * uTexel;
            float z = viewZ(texture2D(uDepth, uv).x);
            float k = 1.0 / (0.02 + abs(z - z0) / max(-z0 * 0.02, 0.05));
            sum += texture2D(uTex, uv).x * k;
            w += k;
          }
          gl_FragColor = vec4(sum / w);
        }
      `,
    });

    this.shaftMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: { ...depthUniforms(), uScene: { value: this.sceneRT.texture }, uSun: { value: new THREE.Vector2() }, uAspect: { value: 1.7 } },
      vertexShader: FS_VERT,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform sampler2D uScene;
        uniform vec2 uSun;
        uniform float uAspect;
        ${DEPTH_GLSL}
        void main() {
          vec2 step = (uSun - vUv) / 28.0;
          float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          vec2 uv = vUv + step * n;
          float sum = 0.0;
          float w = 1.0;
          for (int i = 0; i < 28; i++) {
            float open = texture2D(uDepth, uv).x >= 0.99999 ? 1.0 : 0.0;
            vec2 q = (uv - uSun) * vec2(uAspect, 1.0);
            sum += open * exp(-dot(q, q) * 22.0) * w;
            w *= 0.965;
            uv += step;
          }
          gl_FragColor = vec4(vec3(sum / 28.0), 1.0);
        }
      `,
    });

    this.downMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: { uTex: { value: null }, uTexel: { value: new THREE.Vector2() }, uFirst: { value: 0 }, uThreshold: { value: 1 } },
      vertexShader: FS_VERT,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform sampler2D uTex;
        uniform vec2 uTexel;
        uniform float uFirst;
        uniform float uThreshold;
        vec3 tap(vec2 o) {
          vec3 c = min(texture2D(uTex, vUv + o * uTexel).rgb, vec3(40.0));
          if (uFirst > 0.5) {
            float l = max(c.r, max(c.g, c.b));
            c *= smoothstep(uThreshold * 0.7, uThreshold * 1.8, l);
            c /= 1.0 + l * 0.12; // one hot pixel must not flicker through the whole chain
          }
          return c;
        }
        void main() {
          vec3 c = tap(vec2(0.0)) * 0.125;
          c += (tap(vec2(-2.0, -2.0)) + tap(vec2(2.0, -2.0)) + tap(vec2(-2.0, 2.0)) + tap(vec2(2.0, 2.0))) * 0.03125;
          c += (tap(vec2(0.0, -2.0)) + tap(vec2(-2.0, 0.0)) + tap(vec2(2.0, 0.0)) + tap(vec2(0.0, 2.0))) * 0.0625;
          c += (tap(vec2(-1.0, -1.0)) + tap(vec2(1.0, -1.0)) + tap(vec2(-1.0, 1.0)) + tap(vec2(1.0, 1.0))) * 0.125;
          gl_FragColor = vec4(c, 1.0);
        }
      `,
    });

    this.upMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      transparent: true,
      uniforms: { uTex: { value: null }, uTexel: { value: new THREE.Vector2() } },
      vertexShader: FS_VERT,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform sampler2D uTex;
        uniform vec2 uTexel;
        void main() {
          vec3 c = texture2D(uTex, vUv).rgb * 4.0;
          c += (texture2D(uTex, vUv + vec2(uTexel.x, 0.0)).rgb + texture2D(uTex, vUv - vec2(uTexel.x, 0.0)).rgb + texture2D(uTex, vUv + vec2(0.0, uTexel.y)).rgb + texture2D(uTex, vUv - vec2(0.0, uTexel.y)).rgb) * 2.0;
          c += texture2D(uTex, vUv + uTexel).rgb + texture2D(uTex, vUv - uTexel).rgb + texture2D(uTex, vUv + vec2(uTexel.x, -uTexel.y)).rgb + texture2D(uTex, vUv + vec2(-uTexel.x, uTexel.y)).rgb;
          gl_FragColor = vec4(c / 16.0, 1.0);
        }
      `,
    });

    this.finalMat = new THREE.ShaderMaterial({
      depthTest: false,
      depthWrite: false,
      uniforms: {
        ...sky,
        ...depthUniforms(),
        uScene: { value: this.sceneRT.texture },
        uAO: { value: this.white },
        uAOTexel: { value: new THREE.Vector2() },
        uBloom: { value: this.bloomRT[0].texture },
        uShafts: { value: this.black },
        uShaftColor: { value: new THREE.Vector3() },
        uExposure: { value: 1 },
        uBloomStrength: { value: 0.2 },
        uHaze: { value: 1 / 1500 },
        uWarmth: { value: 1 },
        uCamWorld: { value: new THREE.Matrix4() },
        uPrevViewProj: { value: new THREE.Matrix4() },
        uBlur: { value: 0 },
        uCarInv: { value: Array.from({ length: MAX_SHARP_CARS }, () => new THREE.Matrix4()) },
        uCarCount: { value: 0 },
        uAspect: { value: 1.7 },
        uFrame: { value: 0 },
      },
      vertexShader: FS_VERT,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform sampler2D uScene;
        uniform sampler2D uAO;
        uniform vec2 uAOTexel;
        uniform sampler2D uBloom;
        uniform sampler2D uShafts;
        uniform vec3 uShaftColor;
        uniform float uExposure;
        uniform float uBloomStrength;
        uniform float uHaze;
        uniform float uWarmth;
        uniform mat4 uCamWorld;
        uniform mat4 uPrevViewProj;
        uniform float uBlur;
        uniform mat4 uCarInv[${MAX_SHARP_CARS}];
        uniform int uCarCount;
        uniform float uAspect;
        uniform float uFrame;
        ${DEPTH_GLSL}
        ${SKY_GLSL}

        vec3 worldAt(vec2 uv, float d) { return (uCamWorld * vec4(viewPos(uv, d), 1.0)).xyz; }

        bool onCar(vec3 wp) {
          for (int i = 0; i < ${MAX_SHARP_CARS}; i++) {
            if (i >= uCarCount) break;
            vec3 q = abs((uCarInv[i] * vec4(wp, 1.0)).xyz - vec3(0.0, 0.70, 0.0));
            if (q.x < 1.12 && q.y < 0.655 && q.z < 2.5) return true;
          }
          return false;
        }

        /** Half-res occlusion picked from the sample whose depth matches, so edges do not bleed. */
        float occlusionAt(vec2 uv, float z0) {
          float sum = 0.0;
          float w = 0.0;
          for (int i = 0; i < 4; i++) {
            vec2 o = (vec2(float(i & 1), float(i >> 1)) - 0.5) * uAOTexel;
            float z = viewZ(texture2D(uDepth, uv + o).x);
            float k = 1.0 / (0.02 + abs(z - z0) / max(-z0 * 0.02, 0.05));
            sum += texture2D(uAO, uv + o).x * k;
            w += k;
          }
          return sum / w;
        }

        vec3 shade(vec2 uv, float d) {
          vec3 c = texture2D(uScene, uv).rgb;
          if (d >= 0.99999) return c;
          vec3 vp = viewPos(uv, d);
          float ao = occlusionAt(uv, vp.z);
          // Direct sun is already shadow-mapped: bright surfaces take less.
          float lum = dot(c, vec3(0.3, 0.55, 0.15));
          ao = mix(ao, 1.0, smoothstep(0.35, 1.3, lum) * 0.65);
          c *= mix(vec3(ao), vec3(1.0), (1.0 - ao) * c / (c + 0.35));
          vec3 wd = (uCamWorld * vec4(vp, 0.0)).xyz;
          float dist = length(wd);
          vec3 dir = wd / dist;
          // Air is thicker near the river; tall towers stay clearer.
          float topY = uCamWorld[3].y + wd.y;
          float thin = exp(-max(topY, 0.0) * 0.012);
          float f = 1.0 - exp(-dist * uHaze * mix(0.55, 1.0, thin));
          f = max(f, smoothstep(1500.0, 2700.0, dist));
          return mix(c, hazeColor(dir), f);
        }

        // Fitted ACES film curve (Stephen Hill).
        vec3 film(vec3 c) {
          const mat3 mIn = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
          const mat3 mOut = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
          c = mIn * c;
          c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
          return clamp(mOut * c, 0.0, 1.0);
        }

        void main() {
          float d = texture2D(uDepth, vUv).x;
          vec3 col = shade(vUv, d);

          if (uBlur > 0.0) {
            vec3 wp = worldAt(vUv, d);
            if (!onCar(wp)) {
              vec4 pc = uPrevViewProj * vec4(wp, 1.0);
              vec2 vel = (vUv - (pc.xy / pc.w * 0.5 + 0.5)) * uBlur;
              vec2 velA = vel * vec2(uAspect, 1.0);
              float len = length(velA);
              if (pc.w > 0.0 && len > 0.0012) {
                vel *= min(1.0, 0.045 / len);
                float n = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
                vec3 sum = col;
                float w = 1.0;
                for (int i = 0; i < 9; i++) {
                  vec2 uv = vUv + vel * ((float(i) + 0.5 + n) / 9.0 - 0.5);
                  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) continue;
                  float ds = texture2D(uDepth, uv).x;
                  if (onCar(worldAt(uv, ds))) continue;
                  sum += shade(uv, ds);
                  w += 1.0;
                }
                col = sum / w;
              }
            }
          }

          col += texture2D(uShafts, vUv).r * uShaftColor;
          col += texture2D(uBloom, vUv).rgb * uBloomStrength;

          vec2 q = (vUv - 0.5) * vec2(uAspect * 0.62, 1.0);
          col *= 1.0 - 0.30 * smoothstep(0.16, 1.0, dot(q, q) * 1.55);

          col = film(col * uExposure);
          // Grade: gently cooler shadows, warmer lights, a touch of separation.
          float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
          vec3 shadowTint = mix(vec3(0.97, 0.99, 1.05), vec3(0.955, 0.99, 1.06), uWarmth);
          vec3 lightTint = mix(vec3(1.0), vec3(1.025, 1.0, 0.955), uWarmth);
          col *= mix(shadowTint, lightTint, smoothstep(0.05, 0.65, l));
          col = mix(vec3(l), col, 1.06);
          col = clamp(col, 0.0, 1.0);
          col = mix(col * 12.92, 1.055 * pow(col, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, col));
          float g = fract(52.9829189 * fract(dot(gl_FragCoord.xy + uFrame * 5.588238, vec2(0.06711056, 0.00583715)))) - 0.5;
          gl_FragColor = vec4(col + g * (1.6 / 255.0), 1.0);
        }
      `,
    });
  }

  setSize(widthPx: number, heightPx: number): void {
    const w = Math.max(1, Math.floor(widthPx));
    const h = Math.max(1, Math.floor(heightPx));
    this.sceneRT.setSize(w, h);
    const hw = Math.max(1, w >> 1);
    const hh = Math.max(1, h >> 1);
    this.aoRT.setSize(hw, hh);
    this.aoBlurRT.setSize(hw, hh);
    this.shaftRT.setSize(Math.max(1, w >> 2), Math.max(1, h >> 2));
    for (let i = 0; i < BLOOM_LEVELS; i++) this.bloomRT[i].setSize(Math.max(1, w >> (i + 1)), Math.max(1, h >> (i + 1)));
    (this.aoMat.uniforms.uTexel.value as THREE.Vector2).set(1 / hw, 1 / hh);
    (this.aoBlurMat.uniforms.uTexel.value as THREE.Vector2).set(1 / hw, 1 / hh);
    (this.finalMat.uniforms.uAOTexel.value as THREE.Vector2).set(1 / hw, 1 / hh);
    this.finalMat.uniforms.uAspect.value = this.shaftMat.uniforms.uAspect.value = w / h;
    this.hasHistory = false;
  }

  render(dt: number, sharpCars: THREE.Object3D[]): void {
    const { renderer, camera, settings } = this;
    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(this.sceneRT);
    renderer.clear();
    renderer.render(this.scene, camera);
    this.lastDrawCalls = renderer.info.render.calls;
    this.lastTriangles = renderer.info.render.triangles;

    for (const m of [this.aoMat, this.aoBlurMat, this.shaftMat, this.finalMat]) {
      (m.uniforms.uNearFar.value as THREE.Vector2).set(camera.near, camera.far);
      (m.uniforms.uInvProj.value as THREE.Matrix4).copy(camera.projectionMatrixInverse);
    }

    if (this.ambientOcclusion) {
      this.aoMat.uniforms.uProjScale.value = this.aoRT.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
      this.pass(this.aoMat, this.aoRT);
      this.pass(this.aoBlurMat, this.aoBlurRT);
    }
    this.finalMat.uniforms.uAO.value = this.ambientOcclusion ? this.aoBlurRT.texture : this.white;

    // Bloom: blur down the chain, then add back up.
    this.downMat.uniforms.uThreshold.value = settings.bloomThreshold;
    let src: THREE.WebGLRenderTarget = this.sceneRT;
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      this.downMat.uniforms.uTex.value = src.texture;
      this.downMat.uniforms.uFirst.value = i === 0 ? 1 : 0;
      (this.downMat.uniforms.uTexel.value as THREE.Vector2).set(1 / src.width, 1 / src.height);
      this.pass(this.downMat, this.bloomRT[i]);
      src = this.bloomRT[i];
    }
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    for (let i = BLOOM_LEVELS - 1; i > 0; i--) {
      this.upMat.uniforms.uTex.value = this.bloomRT[i].texture;
      (this.upMat.uniforms.uTexel.value as THREE.Vector2).set(1 / this.bloomRT[i].width, 1 / this.bloomRT[i].height);
      this.pass(this.upMat, this.bloomRT[i - 1]);
    }
    renderer.autoClear = autoClear;

    // Sun shafts, only while looking roughly towards the sun.
    // A camera cut must not smear.
    if (camera.position.distanceTo(this.prevCam) > 12) this.hasHistory = false;
    this.prevCam.copy(camera.position);
    const f = this.finalMat.uniforms;
    const toSun = this.tmpV.copy(this.sky.uSunDir.value);
    const look = camera.getWorldDirection(this.tmpV2);
    const facing = THREE.MathUtils.smoothstep(toSun.dot(look), 0.45, 0.8) * settings.shafts * (1 - this.sky.uNight.value);
    if (facing > 0.001) {
      toSun.multiplyScalar(1000).add(camera.position).project(camera);
      (this.shaftMat.uniforms.uSun.value as THREE.Vector2).set(toSun.x * 0.5 + 0.5, toSun.y * 0.5 + 0.5);
      this.pass(this.shaftMat, this.shaftRT);
      f.uShafts.value = this.shaftRT.texture;
      (f.uShaftColor.value as THREE.Vector3).set(1.0, 0.56, 0.26).multiplyScalar(facing * 0.55);
    } else {
      f.uShafts.value = this.black;
    }

    this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    (f.uCamWorld.value as THREE.Matrix4).copy(camera.matrixWorld);
    (f.uPrevViewProj.value as THREE.Matrix4).copy(this.hasHistory ? this.prevViewProj : this.viewProj);
    this.prevViewProj.copy(this.viewProj);
    // A 1/140 s shutter whatever the frame rate.
    f.uBlur.value = this.motionBlur && this.hasHistory ? Math.min(1, 1 / 140 / Math.max(dt, 1 / 240)) : 0;
    const inv = f.uCarInv.value as THREE.Matrix4[];
    const n = Math.min(sharpCars.length, MAX_SHARP_CARS);
    for (let i = 0; i < n; i++) inv[i].copy(sharpCars[i].matrixWorld).invert();
    f.uCarCount.value = n;
    // Like a camera on automatic: opens up when the low sun is behind it.
    const flatLook = Math.hypot(look.x, look.z) || 1;
    const sun = this.sky.uSunDir.value;
    const sunFlat = Math.hypot(sun.x, sun.z) || 1;
    const intoSun = (look.x * sun.x + look.z * sun.z) / (flatLook * sunFlat);
    const wanted = 1 + 0.42 * THREE.MathUtils.smoothstep(-intoSun, -0.75, 0.35) * (1 - this.sky.uNight.value);
    this.autoGain += (wanted - this.autoGain) * (this.hasHistory ? 1 - Math.exp(-dt * 1.6) : 1);
    f.uExposure.value = settings.exposure * this.autoGain;
    this.hasHistory = true;
    f.uBloomStrength.value = settings.bloomStrength;
    f.uHaze.value = settings.hazeDensity;
    f.uWarmth.value = settings.warmth;
    f.uFrame.value = (f.uFrame.value + 1) % 64;
    this.pass(this.finalMat, prevTarget);
  }

  private pass(mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.renderer.setRenderTarget(target);
    this.quad.material = mat;
    this.quad.render(this.renderer);
  }
}

function solid(v: number): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([v, v, v, 255]), 1, 1);
  t.needsUpdate = true;
  return t;
}
