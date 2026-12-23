import * as THREE from 'three';
import { SKY_GLSL, SkyUniforms } from './EveningSky';

/** Torinranta quay line in the water shader (world x, z). */
const QUAY_A = [-426.0, 114.0] as const;
const QUAY_B = [-208.0, -228.0] as const;

const WATER_NOISE_GLSL = /* glsl */ `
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

`;

const FROZEN_GLSL = /* glsl */ `
// Winter: the estuary is frozen solid under wind-packed snow, with bare blue ice patches,
// pressure ridges and (at night) warm lamp pools along the Torinranta quay.
vec3 frozenEstuary(vec2 p, float dist, vec3 V, vec3 L, bool night, float dayFrac) {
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
  vec3 skyRefl = night ? nightSkyPlain(R) : eveningSky(R, 3.0);
  col = mix(col, skyRefl, fres * (0.15 + 0.55 * bare));
  vec3 H = normalize(L + V);
  col += uKeyCol * pow(max(dot(Nn, H), 0.0), 90.0) * 0.05 * bare;
  if (night) {
    float dQuay = distToSegment(p, vec2(-426.0, 114.0), vec2(-208.0, -228.0));
    col += vec3(1.0, 0.55, 0.22) * 0.05 * (1.0 - smoothstep(4.0, 40.0, dQuay)) * (0.6 + 0.4 * (1.0 - bare));
  }
  return col;
}

`;

/**
 * Tileable water-slope texture: a few hundred wind-driven sine waves summed over one tile.
 * RG = slope, B = slope squared, so the mip chain also knows how rough the blurred-away waves were.
 */
function makeWaveTexture(size = 256): THREE.DataTexture {
  let seed = 4711;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const sx = new Float32Array(size * size);
  const sy = new Float32Array(size * size);
  const TAU = Math.PI * 2;
  const wind = 0.6;
  for (let w = 0; w < 110; w++) {
    // Whole number of periods across the tile in both directions keeps it seamless.
    const k = 2 + Math.pow(rnd(), 1.7) * 44;
    const ang = wind + (rnd() + rnd() + rnd() - 1.5) * 1.5;
    const kx = Math.round(Math.cos(ang) * k);
    const ky = Math.round(Math.sin(ang) * k);
    const len = Math.hypot(kx, ky);
    if (len < 1) continue;
    const slope = 1 / Math.pow(len, 0.35);
    const phase = rnd() * TAU;
    const cx = new Float32Array(size);
    const sxr = new Float32Array(size);
    for (let x = 0; x < size; x++) {
      cx[x] = Math.cos((TAU * kx * x) / size + phase);
      sxr[x] = Math.sin((TAU * kx * x) / size + phase);
    }
    for (let y = 0; y < size; y++) {
      const c = Math.cos((TAU * ky * y) / size);
      const s = Math.sin((TAU * ky * y) / size);
      for (let x = 0; x < size; x++) {
        const v = (cx[x] * c - sxr[x] * s) * slope;
        sx[y * size + x] += (v * kx) / len;
        sy[y * size + x] += (v * ky) / len;
      }
    }
  }
  let rms = 0;
  for (let i = 0; i < sx.length; i++) rms += sx[i] * sx[i] + sy[i] * sy[i];
  rms = Math.sqrt(rms / sx.length);
  const data = new Uint16Array(size * size * 4);
  const half = THREE.DataUtils.toHalfFloat;
  for (let i = 0; i < sx.length; i++) {
    const a = sx[i] / rms;
    const b = sy[i] / rms;
    data[i * 4] = half(a);
    data[i * 4 + 1] = half(b);
    data[i * 4 + 2] = half(a * a + b * b);
    data[i * 4 + 3] = half(1);
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

/** The Oulujoki estuary: wind ripples, a mirrored city and, in winter, snow-covered ice. */
export class Water {
  readonly mesh: THREE.Mesh;
  readonly uniforms: {
    [key: string]: THREE.IUniform;
    uWinter: { value: number };
    uKeyCol: { value: THREE.Vector3 };
    uHemiCol: { value: THREE.Vector3 };
  };
  /** Mirrored scene pass; switched off on slow machines (the sky is still reflected). */
  reflections = true;

  private readonly target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType });
  private readonly mirrorCam = new THREE.PerspectiveCamera();
  private readonly mirrorMatrix = { value: new THREE.Matrix4() };
  private readonly mirrorMix = { value: 0 };
  private readonly plane = new THREE.Plane();
  private readonly clip = new THREE.Vector4();
  private readonly q = new THREE.Vector4();

  constructor(sky: SkyUniforms) {
    const geo = new THREE.PlaneGeometry(6000, 6000, 1, 1);
    geo.rotateX(-Math.PI / 2);
    this.uniforms = {
      ...sky,
      uWaves: { value: makeWaveTexture() },
      uMirror: { value: this.target.texture },
      uMirrorMatrix: this.mirrorMatrix,
      uMirrorMix: this.mirrorMix,
      uWinter: { value: 0 },
      uKeyCol: { value: new THREE.Vector3(1, 0.7, 0.4) },
      uHemiCol: { value: new THREE.Vector3(0.6, 0.5, 0.5) },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: /* glsl */ `
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uWaves;
        uniform sampler2D uMirror;
        uniform mat4 uMirrorMatrix;
        uniform float uMirrorMix;
        uniform float uWinter;
        uniform vec3 uKeyCol;
        uniform vec3 uHemiCol;
        varying vec3 vWorldPos;
        ${SKY_GLSL}
        ${WATER_NOISE_GLSL}
        ${FROZEN_GLSL}

        /** One drifting layer of ripples: slope in xy, slope variance lost to filtering in z. */
        vec3 waveLayer(vec2 p, float tile, float angle, vec2 speed, float steep) {
          float c = cos(angle);
          float s = sin(angle);
          mat2 r = mat2(c, s, -s, c);
          vec3 w = texture2D(uWaves, r * p / tile + speed * uSkyTime / tile).xyz;
          float lost = max(w.z - dot(w.xy, w.xy), 0.0);
          return vec3((w.xy * r) * steep, lost * steep * steep);
        }

        void main() {
          vec2 p = vWorldPos.xz;
          vec3 toCam = cameraPosition - vWorldPos;
          float dist = length(toCam);
          vec3 V = toCam / max(dist, 0.001);
          bool night = uNight > 0.5;
          vec3 L = normalize(night ? uMoonDir : uSunDir);
          float dQuay = distToSegment(p, vec2(${QUAY_A.join(', ')}), vec2(${QUAY_B.join(', ')}));

          if (uWinter > 0.5) {
            gl_FragColor = vec4(frozenEstuary(p, dist, V, L, night, skyDay()), 1.0);
            return;
          }

          // Gusts darken some stretches and leave others nearly calm.
          float gust = vnoiseGrad(p * 0.008 + uSkyTime * 0.012).x * 0.65 + vnoiseGrad(p * vec2(0.031, 0.022) - uSkyTime * 0.02).x * 0.35;
          float wind = mix(0.35, 1.15, smoothstep(0.25, 0.75, gust));
          vec3 w = waveLayer(p, 23.0, 0.3, vec2(0.75, 0.3), 0.034);
          w += waveLayer(p, 7.3, -0.5, vec2(0.62, -0.25), 0.042);
          w += waveLayer(p, 2.9, 1.1, vec2(0.30, 0.42), 0.040);
          vec2 slope = w.xy * wind;
          float variance = w.z * wind * wind + 0.00012;

          vec3 N = normalize(vec3(-slope.x, 1.0, -slope.y));
          float NdotV = max(dot(N, V), 0.0);
          // Rough water never reaches a full mirror at grazing angles.
          float sigma = sqrt(variance);
          float fresnel = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0) / (1.0 + 11.0 * sigma);

          vec3 R = reflect(-V, N);
          R.y = abs(R.y) + sigma * 0.35;
          R = normalize(R);
          vec3 refl = night ? nightSkyPlain(R) : eveningSky(R, 2.5 + sigma * 14.0);

          if (uMirrorMix > 0.001) {
            vec4 m = uMirrorMatrix * vec4(vWorldPos, 1.0);
            vec2 muv = m.xy / m.w;
            // Ripples smear the mirror image mostly up and down.
            vec2 off = vec2(slope.x * 0.45, slope.y * 0.45) * vec2(0.35, 1.0) / (1.0 + dist * 0.006);
            float smear = (sigma * 0.55 + 0.004) / (1.0 + dist * 0.004);
            vec4 acc = vec4(0.0);
            for (int i = -2; i <= 2; i++) {
              acc += texture2D(uMirror, muv + off + vec2(0.0, float(i) * smear * 0.5)) * (i == 0 ? 1.0 : 0.8);
            }
            acc /= 4.2;
            // Alpha is 0 where the mirror saw only sky; the analytic sky is sharper there.
            refl = mix(refl, acc.rgb / max(acc.a, 0.001), clamp(acc.a, 0.0, 1.0) * uMirrorMix);
          }

          // Peat-brown river water, greener over the shallows by the quay and the islands.
          vec3 light = night ? vec3(0.10) : uKeyCol * max(L.y, 0.0) * 1.2 + uHemiCol * 0.55;
          float shore = max(1.0 - smoothstep(3.0, 30.0, dQuay), max(
            1.0 - smoothstep(50.0, 100.0, length(p - vec2(-405.0, -205.0))),
            max(1.0 - smoothstep(95.0, 165.0, length(p - vec2(-600.0, -290.0))), 1.0 - smoothstep(45.0, 85.0, length(p - vec2(-160.0, -460.0))))));
          vec3 body = mix(vec3(0.020, 0.024, 0.022), vec3(0.052, 0.050, 0.032), shore * 0.7) * light;

          vec3 col = mix(body, refl, clamp(fresnel, 0.0, 1.0));

          // Sun or moon glitter: how many facets tilt just right, given the slope spread.
          vec3 H = normalize(L + V);
          vec2 hs = -H.xz / max(H.y, 0.02) - vec2(slope.x, slope.y);
          float s2 = variance * 1.4 + 0.0011;
          float D = exp(-dot(hs, hs) / (2.0 * s2)) / (6.2832 * s2);
          float glint = min(D * fresnel * 0.055, 24.0);
          col += (night ? vec3(0.06, 0.07, 0.09) : uKeyCol * vec3(1.0, 0.86, 0.62)) * glint;

          if (night && dQuay < 120.0) {
            // Streaks under the quay lamps, one every ~22 m.
            vec2 qa = vec2(${QUAY_A.join(', ')});
            vec2 qb = vec2(${QUAY_B.join(', ')});
            float qLen = length(qb - qa);
            float tq = clamp(dot(p - qa, qb - qa) / (qLen * qLen), 0.0, 1.0);
            vec2 lampXZ = mix(qa, qb, clamp(floor(tq * qLen / 22.0 + 0.5) * 22.0 / qLen, 0.0, 1.0));
            vec3 Lq = normalize(vec3(lampXZ.x - p.x, 6.5, lampXZ.y - p.y));
            float nh = max(dot(N, normalize(Lq + V)), 0.0);
            float fall = (1.0 - smoothstep(12.0, 120.0, dQuay)) / (1.0 + length(lampXZ - p) * 0.02);
            col += vec3(1.25, 0.62, 0.22) * fall * (pow(nh, 260.0) * 1.3 + pow(nh, 46.0) * 0.08);
          }
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.name = 'EstuaryWater';
  }

  setSize(widthPx: number, heightPx: number): void {
    this.target.setSize(Math.max(4, Math.floor(widthPx * 0.4)), Math.max(4, Math.floor(heightPx * 0.4)));
  }

  /** Distance from the camera to the quay edge, negative over the water. */
  private quayDistance(p: THREE.Vector3): number {
    const dx = QUAY_B[0] - QUAY_A[0];
    const dz = QUAY_B[1] - QUAY_A[1];
    const len = Math.hypot(dx, dz);
    return -((p.x - QUAY_A[0]) * dz - (p.z - QUAY_A[1]) * dx) / len;
  }

  /** Draw the city upside down for the water to pick up. Skipped where the river cannot be seen. */
  renderMirror(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, hide: THREE.Object3D[], dt: number): void {
    const d = this.quayDistance(camera.position);
    const wanted = this.reflections && this.uniforms.uWinter.value < 0.5 && (d < 75 || camera.position.y > 14);
    const step = dt * 2.5;
    this.mirrorMix.value = THREE.MathUtils.clamp(this.mirrorMix.value + (wanted ? step : -step), 0, 1);
    if (!this.reflections) this.mirrorMix.value = 0;
    if (this.mirrorMix.value <= 0) return;

    const cam = this.mirrorCam;
    camera.updateMatrixWorld();
    // Mirror the view across y = 0.
    cam.matrixAutoUpdate = false;
    cam.matrixWorldAutoUpdate = false;
    const reflect = new THREE.Matrix4().makeScale(1, -1, 1);
    const flipX = new THREE.Matrix4().makeScale(-1, 1, 1); // keeps triangle winding
    cam.matrixWorld.copy(reflect).multiply(camera.matrixWorld).multiply(flipX);
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    cam.projectionMatrix.copy(camera.projectionMatrix);

    // World -> mirror texture coordinates.
    this.mirrorMatrix.value
      .set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
      .multiply(cam.projectionMatrix)
      .multiply(cam.matrixWorldInverse);

    // Cut away everything below the surface with an oblique near plane.
    this.plane.set(new THREE.Vector3(0, 1, 0), -0.05).applyMatrix4(cam.matrixWorldInverse);
    this.clip.set(this.plane.normal.x, this.plane.normal.y, this.plane.normal.z, this.plane.constant);
    const e = cam.projectionMatrix.elements;
    this.q.set((Math.sign(this.clip.x) + e[8]) / e[0], (Math.sign(this.clip.y) + e[9]) / e[5], -1, (1 + e[10]) / e[14]);
    this.clip.multiplyScalar(2 / this.clip.dot(this.q));
    e[2] = this.clip.x;
    e[6] = this.clip.y;
    e[10] = this.clip.z + 1;
    e[14] = this.clip.w;
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();

    const restore: THREE.Object3D[] = [];
    for (const o of [this.mesh, ...hide]) {
      if (o.visible) {
        o.visible = false;
        restore.push(o);
      }
    }
    const prevTarget = renderer.getRenderTarget();
    const prevShadow = renderer.shadowMap.autoUpdate;
    const prevAlpha = renderer.getClearAlpha();
    renderer.shadowMap.autoUpdate = false;
    renderer.setClearAlpha(0);
    renderer.setRenderTarget(this.target);
    renderer.clear();
    renderer.render(scene, cam);
    renderer.setRenderTarget(prevTarget);
    renderer.setClearAlpha(prevAlpha);
    renderer.shadowMap.autoUpdate = prevShadow;
    for (const o of restore) o.visible = true;
  }
}
