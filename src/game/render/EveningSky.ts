import * as THREE from 'three';

/**
 * Sky shared by the dome, the water, the air perspective and the baked reflections.
 *
 * Evenings use a photographed sky (public/textures/sky_evening.webp, made by scripts/fetch_surfaces.py);
 * nights are procedural. The photo's sun sits in the middle of the image at PHOTO_SUN_ELEV degrees. The
 * shader turns it to the game's sun azimuth and stretches the rows so that the photographed sun always
 * stands where the light comes from, whatever the SUN slider says.
 */
const PHOTO_SUN_ELEV = 7.8;

export interface SkyUniforms {
  [key: string]: THREE.IUniform;
  uSkyMap: { value: THREE.Texture | null };
  uSunDir: { value: THREE.Vector3 };
  uSunElev: { value: number };
  uSkyTime: { value: number };
  uNight: { value: number };
  uMoonDir: { value: THREE.Vector3 };
}

export function createSkyUniforms(sunDir: THREE.Vector3, moonDir: THREE.Vector3): SkyUniforms {
  return {
    uSkyMap: { value: null },
    uSunDir: { value: sunDir.clone() },
    uSunElev: { value: 7.5 },
    uSkyTime: { value: 0 },
    uNight: { value: 0 },
    uMoonDir: { value: moonDir.clone() },
  };
}

export async function loadSkyMap(uniforms: SkyUniforms, url = './textures/sky_evening.webp'): Promise<void> {
  const tex = await new THREE.TextureLoader().loadAsync(url);
  tex.colorSpace = THREE.NoColorSpace; // the shader decodes it
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  uniforms.uSkyMap.value = tex;
}

export const SKY_GLSL = /* glsl */ `
uniform sampler2D uSkyMap;
uniform vec3 uSunDir;
uniform float uSunElev;
uniform float uSkyTime;
uniform float uNight;
uniform vec3 uMoonDir;

float skyDay() { return clamp((uSunElev - 1.5) / 22.5, 0.0, 1.0); }

/** Photographed evening sky for a direction at or above the horizon. lod blurs it. */
vec3 eveningSky(vec3 d, float lod) {
  float az = atan(d.z, d.x) - atan(uSunDir.z, uSunDir.x);
  float e = degrees(asin(clamp(d.y, 0.0, 1.0)));
  float src = e < uSunElev
    ? e * ${PHOTO_SUN_ELEV.toFixed(1)} / uSunElev
    : ${PHOTO_SUN_ELEV.toFixed(1)} + (e - uSunElev) * (90.0 - ${PHOTO_SUN_ELEV.toFixed(1)}) / (90.0 - uSunElev);
  vec2 uv = vec2(0.5 + az * 0.15915494, sqrt(clamp(src / 90.0, 0.0002, 1.0)));
  vec3 c = pow(textureLod(uSkyMap, uv, lod).rgb, vec3(2.2));
  c = c / max(vec3(1.0) - c, vec3(0.012));
  // Lower sun: redder and dimmer air. Higher sun: cooler and brighter.
  float day = skyDay();
  float low = exp(-e / 16.0);
  vec3 dusk = mix(vec3(0.90, 0.80, 0.86), vec3(1.06, 0.72, 0.52), low);
  vec3 noon = mix(vec3(1.04, 1.16, 1.32), vec3(1.05, 1.22, 1.55), low);
  vec3 tint = day < 0.267 ? mix(dusk, vec3(1.0), day / 0.267) : mix(vec3(1.0), noon, (day - 0.267) / 0.733);
  return c * tint;
}

vec3 nightHorizon(vec3 dir) {
  vec3 hDir = normalize(vec3(dir.x, 0.0, dir.z) + vec3(0.00001, 0.0, 0.0));
  vec3 mH = normalize(vec3(uMoonDir.x, 0.0, uMoonDir.z) + vec3(0.00001, 0.0, 0.0));
  float moonH = max(dot(hDir, mH), 0.0);
  return vec3(0.064, 0.044, 0.040) + vec3(0.018, 0.024, 0.040) * moonH * moonH * moonH;
}

/** Night sky without stars or clouds, for reflections. */
vec3 nightSkyPlain(vec3 d) {
  float h = clamp(d.y, 0.0, 1.0);
  vec3 col = mix(nightHorizon(d), vec3(0.013, 0.019, 0.044), smoothstep(0.0, 0.22, h));
  col = mix(col, vec3(0.0030, 0.0058, 0.019), smoothstep(0.16, 0.70, h));
  float moonAmt = max(dot(d, normalize(uMoonDir)), 0.0);
  col += vec3(0.030, 0.040, 0.070) * pow(moonAmt, 10.0);
  col += vec3(0.090, 0.105, 0.140) * pow(moonAmt, 160.0);
  return col;
}

/** Colour of the far air in a view direction: what distant things fade into. */
vec3 hazeColor(vec3 d) {
  if (uNight > 0.5) return nightHorizon(d);
  vec3 h = normalize(vec3(d.x, 0.045, d.z));
  return eveningSky(h, 5.0);
}
`;

const NIGHT_DOME_GLSL = /* glsl */ `
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float cloudFbm(vec2 p) {
  mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 6; i++) {
    v += amp * valueNoise(p);
    p = rot * p * 2.03 + vec2(13.7, 9.2);
    amp *= 0.5;
  }
  return v;
}

/** Clear Nordic night: indigo zenith, stars, the moon and thin clouds lit from below by the town. */
vec3 nightDome(vec3 dir) {
  vec3 moonD = normalize(uMoonDir);
  float h = dir.y;
  vec3 col = nightSkyPlain(dir);
  float moonAmt = max(dot(dir, moonD), 0.0);

  float stars = 0.0;
  if (uEnvBake < 0.5) {
    vec3 sp = dir * 310.0;
    vec3 cell = floor(sp);
    vec3 f = fract(sp) - 0.5;
    float rnd = hash21(cell.xy + cell.z * 17.13);
    if (rnd > 0.986) {
      vec3 off = vec3(hash21(cell.yz + 3.1), hash21(cell.zx + 7.7), hash21(cell.xy + 11.3)) - 0.5;
      float d = length(f - off * 0.55);
      float mag = (rnd - 0.986) / 0.014;
      float tw = 0.85 + 0.15 * sin(uSkyTime * (1.3 + mag * 3.1) + rnd * 91.0);
      stars = smoothstep(0.24, 0.0, d) * (0.18 + mag * mag * 1.5) * tw;
    }
    // The town's lamps drown the faint stars low in the sky.
    stars *= smoothstep(0.10, 0.55, h) * (1.0 - pow(moonAmt, 40.0));
  }

  vec2 uv = dir.xz / (h + 0.13);
  vec2 drift = vec2(uSkyTime * 0.0026, uSkyTime * 0.0011);
  vec2 warp = vec2(cloudFbm(uv * 0.7 + 3.1), cloudFbm(uv * 0.7 + 8.4)) - 0.5;
  float dens = cloudFbm(uv * vec2(0.55, 0.95) + warp * 0.9 + drift);
  vec2 toMoon = normalize(moonD.xz) * 0.16;
  float densM = cloudFbm((uv + toMoon) * vec2(0.55, 0.95) + warp * 0.9 + drift);
  float cover = smoothstep(0.50, 0.78, dens) * smoothstep(0.01, 0.16, h);
  float rim = clamp(0.35 + (dens - densM) * 5.0, 0.0, 1.0);
  vec3 cloudCol = vec3(0.007, 0.009, 0.016);
  cloudCol += vec3(0.060, 0.036, 0.024) * (1.0 - smoothstep(0.02, 0.45, h));
  cloudCol += vec3(0.034, 0.040, 0.058) * rim;
  cloudCol += vec3(0.24, 0.26, 0.32) * pow(moonAmt, 12.0) * (1.2 - cover);
  col = mix(col, cloudCol, cover * 0.85);
  stars *= 1.0 - cover;

  float disc = smoothstep(0.99978, 0.99986, moonAmt);
  if (disc > 0.0) {
    vec3 tu = normalize(cross(moonD, vec3(0.0, 1.0, 0.0)));
    vec3 tv = cross(tu, moonD);
    vec2 muv = vec2(dot(dir, tu), dot(dir, tv)) * 900.0;
    float maria = valueNoise(muv * 0.9 + 3.0) * 0.6 + valueNoise(muv * 2.3) * 0.4;
    col = mix(col, vec3(1.55, 1.58, 1.66) * (0.78 + 0.22 * smoothstep(0.35, 0.7, maria)), disc * (1.0 - cover * 0.7));
  }
  col += vec3(0.030, 0.017, 0.009) * exp(-max(h, 0.0) * 7.0);
  return col + stars * vec3(0.86, 0.92, 1.08);
}
`;

export function createSkyDome(uniforms: SkyUniforms): { mesh: THREE.Mesh; envBake: { value: number } } {
  const envBake = { value: 0 };
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: true,
    fog: false,
    uniforms: { ...uniforms, uEnvBake: envBake },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        vec4 p = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
        gl_Position = p.xyww; // always at the far plane
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uEnvBake;
      varying vec3 vDir;
      ${SKY_GLSL}
      ${NIGHT_DOME_GLSL}
      void main() {
        vec3 dir = normalize(vDir);
        if (dir.y < 0.0) {
          vec3 haze = hazeColor(dir);
          if (uEnvBake > 0.5) {
            // What the ground throws back into reflections: dark road and paving.
            vec3 ground = uNight > 0.5 ? vec3(0.006, 0.006, 0.008) : vec3(0.052, 0.046, 0.044) * (1.0 + skyDay());
            haze = mix(haze * 0.6, ground, smoothstep(0.0, -0.10, dir.y));
          }
          gl_FragColor = vec4(haze, 1.0);
          return;
        }
        if (uNight > 0.5) {
          gl_FragColor = vec4(nightDome(dir), 1.0);
          return;
        }
        vec3 col = eveningSky(dir, 0.0);
        // The photo's lowest rows are plain haze; ease into the colour distant things fade to.
        col = mix(hazeColor(dir), col, smoothstep(0.0, 0.045, dir.y));
        float s = max(dot(dir, normalize(uSunDir)), 0.0);
        if (uEnvBake < 0.5) {
          col += vec3(1.0, 0.62, 0.28) * (pow(s, 2600.0) * 5.0 + pow(s, 260.0) * 0.55);
          col += vec3(20.0, 13.5, 7.0) * smoothstep(0.999962, 0.999982, s);
        } else {
          col = min(col, vec3(6.0)); // the directional light already carries the sun
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1000, 48, 28), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;
  mesh.name = 'SkyDome';
  return { mesh, envBake };
}
