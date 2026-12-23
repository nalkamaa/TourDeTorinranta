import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { PropInstanceMeta, TrackMeta } from '../TrackSpline';

/** Side of the squares the crowd and the cars are grouped into, so that only what is in view gets drawn. */
const CHUNK = 110;

const CAR_TONES = ['#a9abab', '#6d7176', '#141619', '#1f2e49', '#54161a', '#43474b', '#2c3a40', '#83878b', '#2a2c2e'];

const SPONSORS: Array<{ text: string; bg: string; fg: string; font: string }> = [
  { text: 'OULU STREET GP', bg: '#15181d', fg: '#f3f1ea', font: '800 84px Arial, sans-serif' },
  { text: 'KOSKI-KAHVI', bg: '#5a1f16', fg: '#f2e3c6', font: '700 88px Georgia, serif' },
  { text: 'REVONTULI', bg: '#0f3a44', fg: '#a9f0cf', font: 'italic 800 88px Arial, sans-serif' },
  { text: 'TERVA RACING', bg: '#e9e6de', fg: '#1a1a1a', font: '900 84px Arial, sans-serif' },
  { text: 'TORIN LEIPOMO', bg: '#d99a2b', fg: '#30200c', font: '700 82px Georgia, serif' },
  { text: 'OULU STREET GP', bg: '#b3241c', fg: '#ffffff', font: '800 84px Arial, sans-serif' },
  { text: 'PERÄMEREN KALA', bg: '#1d3f7a', fg: '#eef4ff', font: '800 78px Arial, sans-serif' },
  { text: 'POHJOLAN RENGAS', bg: '#f0ede5', fg: '#b3241c', font: 'italic 900 78px Arial, sans-serif' },
];

function glslPalette(name: string, colours: string[]): string {
  const c = new THREE.Color();
  const list = colours.map((h) => {
    c.set(h);
    return `vec3(${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)})`;
  });
  return `const vec3 ${name}[${list.length}] = vec3[${list.length}](${list.join(', ')});`;
}

/** The person models carry marker colours; everyone gets their own coat, trousers, hair or hat, and skin. */
const WARDROBE_GLSL = /* glsl */ `
${glslPalette('COATS', ['#23272e', '#2c3a52', '#59626b', '#7d2a26', '#3d5140', '#b9ad95', '#17181b', '#46607c', '#c08a2c', '#8b8f92', '#5a4634', '#c9c5bb', '#2f5d66', '#a34a24', '#33302d', '#6b2f45'])}
${glslPalette('TROUSERS', ['#222a38', '#2f3b50', '#1b1b1d', '#4a4336', '#5c5b57', '#38393d'])}
${glslPalette('HEADS', ['#3a2a1e', '#6e5132', '#a98a55', '#1d1610', '#8a8783', '#c2a469', '#1f2a3a', '#8e2a24', '#3b3d40', '#c8c2b4'])}
${glslPalette('FACES', ['#d9a98a', '#cf9a78', '#e0b89c', '#c58a68', '#7d5238'])}
vec3 dress(vec3 mark, vec2 seat) {
  float a = fract(sin(dot(seat, vec2(41.37, 17.91))) * 9371.31);
  float b = fract(a * 57.31 + 0.17);
  float c = fract(b * 71.77 + 0.41);
  float d = fract(c * 83.19 + 0.73);
  float skin = min(mark.r, min(mark.g, mark.b));
  float coat = min(mark.r, mark.b) - skin;
  float legs = min(mark.g, mark.b) - skin;
  float hair = min(mark.r, mark.g) - skin;
  vec3 col = vec3(0.012) * (1.0 - clamp(skin + coat + legs + hair, 0.0, 1.0));
  col += FACES[int(a * 4.99)] * skin;
  col += COATS[int(b * 15.99)] * (0.85 + 0.35 * d) * coat;
  col += TROUSERS[int(c * 5.99)] * legs;
  col += HEADS[int(d * 9.99)] * hair;
  return col;
}
`;

function canvasTexture(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, anisotropy: number, flipY = false): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  draw(c.getContext('2d')!);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.flipY = flipY;
  t.anisotropy = anisotropy;
  return t;
}

/** Eight made-up sponsors, one per row. */
export function createBannerAtlas(anisotropy: number): THREE.CanvasTexture {
  return canvasTexture(
    1024,
    1024,
    (g) => {
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      SPONSORS.forEach((s, i) => {
        g.fillStyle = s.bg;
        g.fillRect(0, i * 128, 1024, 128);
        g.fillStyle = s.fg;
        g.font = s.font;
        g.fillText(s.text, 512, i * 128 + 68);
        // Grime, creases and the hem.
        g.fillStyle = 'rgba(0,0,0,0.18)';
        g.fillRect(0, i * 128 + 120, 1024, 8);
        g.fillStyle = 'rgba(255,255,255,0.10)';
        g.fillRect(0, i * 128, 1024, 4);
        for (let k = 0; k < 60; k++) {
          const x = (k * 379) % 1024;
          g.fillStyle = `rgba(20,16,12,${0.03 + (k % 5) * 0.012})`;
          g.fillRect(x, i * 128 + ((k * 53) % 60), 2 + (k % 3), 128);
        }
      });
    },
    anisotropy
  );
}

/** Diamond wire netting. The texture covers 40 cm. */
export function createNettingTexture(anisotropy: number): THREE.CanvasTexture {
  const t = canvasTexture(
    256,
    256,
    (g) => {
      g.clearRect(0, 0, 256, 256);
      g.strokeStyle = '#ffffff';
      g.lineWidth = 4.2;
      const s = 32;
      for (let i = -8; i <= 16; i++) {
        g.beginPath();
        g.moveTo(i * s, 0);
        g.lineTo(i * s + 256, 256);
        g.moveTo(i * s, 256);
        g.lineTo(i * s + 256, 0);
        g.stroke();
      }
    },
    anisotropy
  );
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(2.5, 2.5);
  return t;
}

function featherTexture(anisotropy: number): THREE.CanvasTexture {
  return canvasTexture(
    256,
    1024,
    (g) => {
      const grad = g.createLinearGradient(0, 0, 0, 1024);
      grad.addColorStop(0, '#d6402a');
      grad.addColorStop(0.55, '#b3241c');
      grad.addColorStop(1, '#15181d');
      g.fillStyle = grad;
      g.fillRect(0, 0, 256, 1024);
      g.save();
      g.translate(132, 560);
      g.rotate(-Math.PI / 2);
      g.fillStyle = '#ffffff';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = '800 104px Arial, sans-serif';
      g.fillText('OULU STREET GP', 0, 0, 800);
      g.restore();
    },
    anisotropy
  );
}

/** Spectators, parked cars, the market, boats and banners: everything that makes the streets look lived in. */
export class StreetLife {
  readonly group = new THREE.Group();
  private readonly time = { value: 0 };
  private readonly boats: THREE.Object3D[] = [];
  private readonly crowd: THREE.InstancedMesh[] = [];

  constructor(gltf: GLTF, props: TrackMeta['props'], anisotropy: number) {
    this.group.name = 'StreetLife';
    const mats = new Map<string, THREE.MeshStandardMaterial>();
    gltf.scene.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      if (m) mats.set(m.name, m);
    });
    this.dressMaterials(mats, anisotropy);

    const spread = (list: PropInstanceMeta[] | undefined, prefix: string, single = false) => {
      if (!list) return;
      const groups = new Map<string, PropInstanceMeta[]>();
      for (const p of list) {
        const key = `${single ? '' : (p.kind ?? 0)}|${Math.floor(p.pos[0] / CHUNK)}|${Math.floor(p.pos[2] / CHUNK)}`;
        const g = groups.get(key);
        if (g) g.push(p);
        else groups.set(key, [p]);
      }
      for (const [key, items] of groups) this.addInstances(gltf, `${prefix}${key.split('|')[0]}`, items);
    };
    spread(props.people, 'Life_Person');
    spread(props.cars, 'Life_Car');
    spread(props.stalls, 'Life_Stall');
    spread(props.benches, 'Life_Bench', true);
    spread(props.banners, 'Life_Banner', true);
    spread(props.bays, 'Life_Bay', true);
    spread(props.clutter, 'Life_Clutter');
    for (const b of props.boats ?? []) {
      const src = gltf.scene.getObjectByName(`Life_Boat${b.kind ?? 0}`);
      if (!src) continue;
      const boat = src.clone();
      boat.position.set(...b.pos);
      boat.rotation.set(0, b.yaw, 0, 'YXZ');
      boat.scale.setScalar(b.scale);
      boat.traverse((o) => {
        o.castShadow = true;
        o.receiveShadow = true;
      });
      this.boats.push(boat);
      this.group.add(boat);
    }
  }

  private dressMaterials(mats: Map<string, THREE.MeshStandardMaterial>, anisotropy: number): void {
    const people = mats.get('Mat_People');
    if (people) {
      people.vertexColors = true;
      people.envMapIntensity = 0.8;
      // Nobody stands perfectly still: a sway for everyone, a bounce for the keen ones.
      people.onBeforeCompile = (shader) => {
        shader.uniforms.uLifeTime = this.time;
        shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\nuniform float uLifeTime;\n${WARDROBE_GLSL}`).replace(
          '#include <color_vertex>',
          /* glsl */ `#include <color_vertex>
          #ifdef USE_INSTANCING
            vColor.rgb = dress(color.rgb, instanceMatrix[3].xz + instanceMatrix[3].y * 3.7);
          #endif`
        ).replace(
          '#include <begin_vertex>',
          /* glsl */ `#include <begin_vertex>
          #ifdef USE_INSTANCING
            float who = fract(sin(dot(instanceMatrix[3].xz, vec2(12.9898, 78.233))) * 43758.5453);
            float reach = smoothstep(0.3, 1.8, transformed.y);
            transformed.x += sin(uLifeTime * (0.9 + who) + who * 40.0) * 0.022 * reach;
            transformed.z += cos(uLifeTime * (0.7 + who * 0.8) + who * 23.0) * 0.018 * reach;
            float keen = step(0.62, who);
            transformed.y += keen * abs(sin(uLifeTime * (3.4 + who * 1.6) + who * 31.0)) * 0.045 * step(0.02, transformed.y);
          #endif`
        );
      };
      people.customProgramCacheKey = () => 'people';
    }
    const paint = mats.get('Mat_ParkedPaint');
    if (paint) {
      paint.color.set('#ffffff');
      paint.envMapIntensity = 0.85;
      paint.roughness = 0.34;
    }
    const feather = mats.get('Mat_LifeBanner');
    if (feather) {
      feather.color.set('#ffffff');
      feather.map = featherTexture(anisotropy);
      feather.side = THREE.DoubleSide;
      feather.onBeforeCompile = (shader) => {
        shader.uniforms.uLifeTime = this.time;
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nuniform float uLifeTime;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed.z += sin(uLifeTime * 3.1 + position.y * 2.3 + position.x * 5.0) * 0.07 * position.x;');
      };
      feather.customProgramCacheKey = () => 'feather';
    }
    for (const [name, m] of mats) {
      if (name.startsWith('Mat_Canvas') || name.startsWith('Mat_Boat') || name === 'Mat_LifeCloth') m.side = THREE.DoubleSide;
    }
  }

  private addInstances(gltf: GLTF, name: string, items: PropInstanceMeta[]): void {
    const src = gltf.scene.getObjectByName(name);
    if (!src) return;
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    src.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mat = mesh.material as THREE.MeshStandardMaterial;
      const inst = new THREE.InstancedMesh(mesh.geometry, mat, items.length);
      items.forEach((p, i) => {
        dummy.position.set(...p.pos);
        dummy.rotation.set(0, p.yaw, 0);
        dummy.scale.setScalar(p.scale);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
        if (mat.name === 'Mat_ParkedPaint') inst.setColorAt(i, color.set(CAR_TONES[(p.tone ?? 0) % CAR_TONES.length]));
      });
      inst.name = name;
      inst.castShadow = mat.name !== 'Mat_BayLine';
      inst.receiveShadow = true;
      inst.computeBoundingSphere();
      if (mat.name === 'Mat_People') this.crowd.push(inst);
      this.group.add(inst);
    });
  }

  update(timeSec: number, camera: THREE.Vector3): void {
    this.time.value = timeSec;
    this.boats.forEach((b, i) => {
      b.position.y = 0.05 * Math.sin(timeSec * 0.9 + i * 1.7) - 0.02;
      b.rotation.z = 0.022 * Math.sin(timeSec * 0.7 + i * 2.3);
      b.rotation.x = 0.012 * Math.sin(timeSec * 0.83 + i);
    });
    for (const c of this.crowd) {
      const s = c.boundingSphere!;
      c.visible = s.center.distanceTo(camera) - s.radius < 230;
    }
  }
}
