import * as THREE from 'three';
import { SURFACE_NOISE_GLSL, type SurfaceLibrary } from './Surfaces';

/**
 * Building walls. The city model gives each wall as one flat quad with its size, a per-building random number
 * and a style (see blender/facades.py). Windows, frames, rooms behind the glass, doors, shopfronts, signs and
 * weathering are all worked out here per pixel, so every building differs and nothing blurs up close.
 */
export interface FacadeUniforms {
  [key: string]: THREE.IUniform;
  /** Share of rooms with the lights on. */
  uLit: { value: number };
  /** Brightness of a lit room. */
  uLitGain: { value: number };
  /** Daylight reaching the rooms and the glass surroundings. */
  uRoomDay: { value: number };
}

const SHOP_NAMES = [
  'KAHVILA', 'APTEEKKI', 'KIRJAKAUPPA', 'LEIPOMO', 'KUKKAKAUPPA', 'RAVINTOLA', 'PARTURI', 'OPTIKKO',
  'KONDITORIA', 'PYÖRÄHUOLTO', 'KULTASEPPÄ', 'MUSIIKKI', 'LELUKAUPPA', 'SUUTARI', 'TORIKAHVILA', 'JÄÄTELÖ',
];
const SHOP_FONTS = ['600 46px Georgia, serif', '700 46px Arial, sans-serif', '500 48px "Trebuchet MS", sans-serif', 'italic 600 50px Georgia, serif'];

function makeSignAtlas(anisotropy: number): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 1024;
  const g = c.getContext('2d')!;
  g.fillStyle = '#000';
  g.fillRect(0, 0, 1024, 1024);
  g.fillStyle = '#fff';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  SHOP_NAMES.forEach((name, i) => {
    g.font = SHOP_FONTS[i % SHOP_FONTS.length];
    const spaced = i % 4 === 1 ? name.split('').join('\u200a\u2009') : name;
    g.fillText(spaced, 512, i * 64 + 33);
  });
  const t = new THREE.CanvasTexture(c);
  t.flipY = false;
  t.anisotropy = anisotropy;
  t.generateMipmaps = true;
  return t;
}

const FACADE_GLSL = /* glsl */ `
${SURFACE_NOISE_GLSL}
uniform sampler2D uPlasterCol;
uniform sampler2D uPlasterNor;
uniform sampler2D uBrickCol;
uniform sampler2D uBrickNor;
uniform sampler2D uBoardCol;
uniform sampler2D uBoardNor;
uniform sampler2D uSigns;
uniform float uLit;
uniform float uLitGain;
uniform float uRoomDay;
varying vec3 vFacW;
varying vec2 vFac;
flat varying vec4 vFacInfo; // wall length, wall height, seed, style

float fHash1(float n) { return fract(sin(n * 91.3458 + 4.17) * 47453.5453); }
float fHash(vec2 p) { return sHash(p + 0.37); }

vec3 plasterPaint(float r) {
  if (r < 0.14) return vec3(0.60, 0.42, 0.19);   // ochre
  if (r < 0.28) return vec3(0.63, 0.55, 0.40);   // cream
  if (r < 0.40) return vec3(0.62, 0.48, 0.27);   // pale yellow
  if (r < 0.51) return vec3(0.52, 0.27, 0.17);   // terracotta
  if (r < 0.62) return vec3(0.56, 0.36, 0.27);   // salmon
  if (r < 0.73) return vec3(0.45, 0.45, 0.41);   // stone grey
  if (r < 0.84) return vec3(0.35, 0.41, 0.36);   // grey green
  if (r < 0.92) return vec3(0.66, 0.62, 0.54);   // off-white
  return vec3(0.30, 0.37, 0.43);                 // grey blue
}
vec3 woodPaint(float r) {
  if (r < 0.18) return vec3(0.37, 0.42, 0.35);   // sage
  if (r < 0.36) return vec3(0.62, 0.45, 0.20);   // yellow ochre
  if (r < 0.52) return vec3(0.60, 0.55, 0.44);   // cream
  if (r < 0.66) return vec3(0.30, 0.38, 0.46);   // blue grey
  if (r < 0.80) return vec3(0.56, 0.38, 0.28);   // pink ochre
  if (r < 0.88) return vec3(0.60, 0.50, 0.30);   // pale yellow
  return vec3(0.33, 0.075, 0.045);               // red ochre
}
vec3 frameColor(float r, vec3 trimCol) {
  if (r < 0.40) return trimCol;
  if (r < 0.62) return vec3(0.17, 0.065, 0.035); // red-brown
  if (r < 0.80) return vec3(0.045, 0.075, 0.06); // dark green
  return vec3(0.055, 0.05, 0.048);               // near black
}

// Signed distance to a box (negative inside).
float sdBox2(vec2 p, vec2 h) {
  vec2 d = abs(p) - h;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

/** What you see through a window: a simple room with a lamp, curtains and blinds. p = on the glass, metres from its centre. */
vec3 roomColor(vec2 p, vec3 dir, vec2 halfWin, float id, float lit, bool shop) {
  vec3 lampCol = mix(vec3(1.0, 0.60, 0.27), vec3(1.0, 0.80, 0.55), fHash1(id + 2.0));
  if (shop) lampCol = mix(vec3(1.0, 0.62, 0.30), vec3(1.0, 0.80, 0.56), fHash1(id + 2.0));
  int kind = int(fHash1(id + 21.0) * 4.99); // 0, 4 shelves, 1 cafe, 2 clothes, 3 gallery
  float depth = shop ? 5.5 : 3.6;
  vec2 halfRoom = shop ? vec2(halfWin.x + 0.6, 1.6) : vec2(1.9, 1.35);
  vec3 d = dir;
  d.z = max(d.z, 0.05);
  // Nearest of side walls, floor/ceiling and back wall.
  vec2 s2 = vec2(d.x < 0.0 ? -1.0 : 1.0, d.y < 0.0 ? -1.0 : 1.0);
  vec2 tSide = (s2 * halfRoom - p) / (s2 * max(abs(d.xy), vec2(1e-4)));
  float tBack = depth / d.z;
  float t = min(min(tSide.x, tSide.y), tBack);
  vec3 h = vec3(p, 0.0) + d * t;
  vec3 wallTone = mix(vec3(0.62, 0.55, 0.46), vec3(0.50, 0.55, 0.56), fHash1(id + 5.0));
  vec3 alb = wallTone;
  if (t == tSide.y) alb = d.y > 0.0 ? vec3(0.78) : vec3(0.24, 0.16, 0.10);
  else {
    // Furniture, shelves and pictures as blocks of tone.
    vec2 g = t == tBack ? h.xy : vec2(h.z, h.y);
    vec2 c = floor(vec2(g.x * 1.25 + id * 3.1, g.y * (shop ? 2.4 : 1.1)));
    float b = fHash(c + id);
    if (shop && kind == 1) {
      // Café: panelled wall, a dark menu board, tables and chairs below.
      alb = mix(vec3(0.42, 0.30, 0.20), vec3(0.55, 0.50, 0.42), step(0.12, g.y)) * (0.92 + 0.08 * step(0.08, fract(g.x / 0.6)));
      if (abs(g.x) < 1.0 && g.y > 0.25 && g.y < 0.95 && t == tBack) alb = mix(vec3(0.03), vec3(0.5), step(0.62, fHash(floor(vec2(g.x / 0.05, g.y / 0.11)))) * step(0.35, fract(g.y / 0.11)));
      if (g.y < -0.75) alb = vec3(0.10, 0.07, 0.05) * (0.5 + b);
    }
    else if (shop && kind == 2) {
      // Clothes on rails along pale walls.
      alb = vec3(0.62, 0.60, 0.57);
      float hang = floor(g.x / 0.11);
      if (g.y < 0.15 && g.y > -0.75 - 0.25 * fHash1(hang + id)) alb = 0.55 * mix(vec3(0.12, 0.13, 0.17), mix(vec3(0.55, 0.20, 0.16), vec3(0.62, 0.56, 0.44), fHash1(hang * 1.7 + id)), fHash1(hang + id * 3.0));
    }
    else if (shop && kind == 3) {
      // Bright and nearly empty: white walls and framed pictures.
      alb = vec3(0.72, 0.71, 0.68);
      vec2 f = fract(vec2(g.x / 1.1, g.y / 1.3 + 0.35)) - 0.5;
      if (abs(f.x) < 0.30 && abs(f.y) < 0.33) alb = mix(vec3(0.16, 0.30, 0.36), vec3(0.62, 0.40, 0.18), b) * (0.6 + 0.6 * fHash(floor(g * 7.0)));
    }
    else if (shop) {
      // Shelves of goods.
      float shelf = fract(g.y / 0.42 + 0.5);
      vec2 item = vec2(floor(g.x / 0.16 + id * 5.0), floor(g.y / 0.42 + 0.5));
      float hgt = 0.35 + 0.5 * fHash(item + id);
      vec3 goods = mix(mix(vec3(0.60, 0.34, 0.18), vec3(0.18, 0.32, 0.42), step(0.5, fHash1(id + 3.3))), vec3(0.46, 0.44, 0.38), fHash(item + 3.0)) * (0.35 + 0.9 * fHash(item + 9.0));
      alb = g.y > halfRoom.y - 0.75 ? alb : mix(mix(vec3(0.20, 0.13, 0.08), goods, step(shelf, hgt)), vec3(0.45, 0.32, 0.2), step(0.93, shelf));
    }
    else if (g.y < -0.2 + 0.5 * fHash1(id + 9.0)) alb *= 0.35 + 0.5 * b;
    else if (b > 0.86) alb *= vec3(0.55, 0.45, 0.42);
  }
  vec3 lampPos = vec3((fHash1(id + 7.0) - 0.5) * 1.6, halfRoom.y - 0.35, 1.9);
  float ld = length(h - lampPos);
  vec3 col = alb * lampCol * (0.35 + 1.5 / (1.0 + ld * ld * 1.6));
  // The lamp itself.
  vec3 toL = lampPos - vec3(p, 0.0);
  float along = dot(toL, normalize(d));
  float miss = length(toL - normalize(d) * along);
  if (!shop) col += lampCol * 2.2 * smoothstep(0.17, 0.10, miss) * step(0.0, along);
  vec3 day = alb * vec3(0.30, 0.34, 0.42) * exp(-h.z * 0.75);
  vec3 outc = mix(day * uRoomDay, col * uLitGain, lit);
  if (shop) {
    // What stands in the window itself.
    vec2 q = p + d.xy / d.z * 0.55;
    vec3 front = lampCol * uLitGain * 0.16 * lit + vec3(0.10, 0.11, 0.13) * uRoomDay;
    float slot = floor(q.x / 0.75);
    vec2 m = vec2(q.x - (slot + 0.5) * 0.75, q.y);
    float r = fHash1(slot + id * 7.0);
    float inFront = 0.0;
    if (kind == 2 && r > 0.35) {
      inFront = max(step(length((m - vec2(0.0, 0.52)) / vec2(0.10, 0.13)), 1.0), step(abs(m.x), 0.21 - 0.10 * smoothstep(0.1, -0.2, m.y)) * step(m.y, 0.36) * step(-1.1, m.y));
      front *= mix(vec3(0.5, 0.6, 0.9), vec3(1.4, 0.7, 0.5), fHash1(r * 9.0));
    } else if (kind == 1 && r > 0.4) {
      inFront = max(step(abs(m.y + 0.62), 0.02) * step(abs(m.x), 0.30), step(abs(m.x), 0.02) * step(m.y, -0.62));
      front *= 0.5;
    } else if (kind != 1 && r > 0.55) {
      inFront = step(m.y, -0.45 - 0.35 * r) * step(abs(m.x), 0.30);
      front *= 0.6 + r;
    }
    outc = mix(outc, front, inFront);
    if (kind == 1) {
      // Pendant lamps over the tables.
      vec2 z = p + d.xy / d.z * 1.6;
      vec2 l = vec2(fract(z.x / 0.9) - 0.5, (z.y - 0.62) / 0.9);
      outc += lampCol * uLitGain * lit * 1.6 * smoothstep(0.10, 0.06, length(l));
    }
  }
  // Curtains or a roller blind just inside the glass.
  if (!shop) {
    float cur = fHash1(id + 11.0);
    vec2 q = p + d.xy / d.z * 0.12;
    vec3 cloth = mix(vec3(0.66, 0.60, 0.50), vec3(0.50, 0.34, 0.26), step(0.75, fHash1(id + 12.0)));
    float fold = 0.72 + 0.28 * sin(q.x * 46.0 + id * 9.0 + sin(q.y * 1.7) * 0.8);
    vec3 clothLit = cloth * fold * mix(vec3(uRoomDay) * vec3(0.34, 0.37, 0.43), lampCol * uLitGain * 0.42, lit);
    float cover = 0.0;
    if (cur < 0.55) cover = step(halfWin.x * (0.86 - 0.42 * fHash1(id + 13.0)), abs(q.x));
    else if (cur < 0.72) { cover = step(halfWin.y * (1.0 - 1.5 * fHash1(id + 14.0)), q.y); clothLit = cloth * mix(vec3(uRoomDay * 0.36), lampCol * uLitGain * 0.55, lit); }
    outc = mix(outc, clothLit, cover);
  }
  return outc;
}
`;

const FACADE_MAIN = /* glsl */ `
  float wallL = vFacInfo.x, wallH = vFacInfo.y, seed = vFacInfo.z;
  int style = int(vFacInfo.w + 0.5);
  vec2 P = vFac;
  vec2 px = max(fwidth(P), vec2(1e-4));
  float aa = max(px.x, px.y);

  // Wall frame in view space: T along the wall, U up, N out.
  vec3 fN = normalize(vNormal);
  vec3 fU = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
  vec3 fT = normalize(cross(fU, fN));
  bool flatTop = abs(dot(fU, fN)) > 0.95;
  vec3 look = -normalize(vViewPosition);
  vec3 ray = vec3(dot(look, fT), dot(look, fU), max(0.02, dot(look, -fN)));

  float r1 = fHash1(seed * 17.0 + 1.0), r2 = fHash1(seed * 23.0 + 2.0), r3 = fHash1(seed * 31.0 + 3.0), r4 = fHash1(seed * 41.0 + 4.0);
  vec3 paint = style == 2 ? woodPaint(seed) : plasterPaint(r1);
  vec3 trimCol = style == 2 ? vec3(0.68, 0.65, 0.58) : mix(paint, vec3(0.70, 0.67, 0.60), 0.72);
  if (style == 1 || style == 5) { paint = mix(vec3(0.29, 0.115, 0.07), vec3(0.36, 0.20, 0.12), r1); if (r1 > 0.72) paint = vec3(0.44, 0.33, 0.20); trimCol = vec3(0.42, 0.40, 0.37); }
  if (style == 3) { paint = r1 < 0.35 ? vec3(0.55, 0.55, 0.53) : r1 < 0.6 ? vec3(0.12, 0.13, 0.14) : r1 < 0.8 ? vec3(0.30, 0.17, 0.10) : vec3(0.40, 0.42, 0.44); trimCol = vec3(0.10, 0.105, 0.11); }
  if (style == 4) trimCol = mix(plasterPaint(r1), vec3(0.70, 0.67, 0.60), 0.72);
  vec3 frameCol = style == 3 ? vec3(0.05) : frameColor(r2, vec3(0.66, 0.64, 0.58));

  vec2 surfUv = P + seed * 37.0;
  vec3 wallCol;
  vec3 wallN;
  float wallRough = 0.88;
  float speck = sFbm(vFacW.xz * 0.21 + vFacW.y * 0.13 + seed * 9.0);
  if (style == 1 || style == 5) {
    vec3 b = texture2D(uBrickCol, surfUv / 1.55).rgb;
    float bl = dot(b, vec3(0.45, 0.4, 0.15));
    wallCol = paint * clamp(bl / 0.125, 0.25, 2.6);
    wallCol = mix(wallCol, b, 0.25);
    wallN = texture2D(uBrickNor, surfUv / 1.55).xyz * 2.0 - 1.0;
  } else if (style == 2) {
    // Horizontal cladding below, upright boards above the last floor.
    vec2 bu = surfUv / 1.6;
    vec3 b = texture2D(uBoardCol, bu.yx).rgb;
    wallCol = paint * clamp(dot(b, vec3(0.333)) / 0.36, 0.3, 1.5);
    wallN = texture2D(uBoardNor, bu.yx).xyz * 2.0 - 1.0;
    wallN.xy = vec2(wallN.y, wallN.x) * 0.9;
    float lap = fract(P.y / 0.165);
    float lapK = clamp(1.0 - aa * 9.0, 0.0, 1.0);
    wallCol *= mix(0.93, mix(0.42, 1.0, smoothstep(0.0, 0.13, lap)), lapK);
    wallN.y += lapK * (0.28 * (1.0 - lap) - 0.1);
  } else if (style == 3) {
    wallCol = paint * (0.95 + 0.1 * speck);
    wallN = vec3(0.0, 0.0, 1.0);
    wallRough = 0.5;
  } else {
    vec3 b = texture2D(uPlasterCol, surfUv / 2.6).rgb;
    wallCol = (style == 4 ? trimCol : paint) * clamp(dot(b, vec3(0.333)) / 0.60, 0.5, 1.4);
    wallN = texture2D(uPlasterNor, surfUv / 2.6).xyz * 2.0 - 1.0;
    wallN.xy *= 0.55;
  }
  vec3 cleanWall = wallCol;

  bool glassHit = false;
  float facGlass = 0.0;
  float facRough = wallRough;
  float facSun = 1.0;
  float facAO = 1.0;
  vec3 facEmit = vec3(0.0);
  float paneId = 0.0;

  if (style <= 3 && !flatTop) {
    float groundH = style == 2 ? 0.95 : style == 1 ? 3.5 : style == 3 ? 4.0 : 3.7;
    float wantFloor = style == 2 ? 3.1 : style == 1 ? 3.05 : style == 3 ? 3.4 : 3.55;
    float wantBay = style == 2 ? 2.5 : style == 1 ? 3.4 : style == 3 ? 3.0 : mix(2.6, 3.1, r3);
    vec2 win = style == 2 ? vec2(1.02, 1.62) : style == 1 ? vec2(mix(1.5, 2.45, r3), 1.42) : style == 3 ? vec2(2.5, 2.35) : vec2(mix(1.12, 1.34, r4), 2.02);
    float recess = style == 2 ? 0.09 : style == 3 ? 0.10 : 0.21;
    float topBand = style == 3 ? 0.35 : 0.62;
    bool dormer = P.y > 30.0;
    if (dormer) { groundH = 40.0; wallH = 41.15; topBand = 0.0; wantFloor = 1.15; win = vec2(0.92, 0.88); wantBay = 1.45; recess = 0.06; }
    // A low wall has no separate ground floor.
    if (!dormer && wallH < groundH + wantFloor * 0.8 + topBand) groundH = min(0.95, wallH * 0.25);
    float nF = max(1.0, floor((wallH - topBand - groundH) / wantFloor + 0.35));
    float fh = (wallH - topBand - groundH) / nF;
    float margin = dormer ? 0.0 : style == 3 ? 0.25 : 0.55;
    float nB = floor((wallL - margin * 2.0) / wantBay + 0.25);
    float bay = nB > 0.0 ? (wallL - margin * 2.0) / nB : 1.0;
    win.x = min(win.x, bay - (style == 3 ? 0.35 : 0.75));
    win.y = min(win.y, fh - 0.85);

    bool ground = P.y < groundH;
    bool tallGround = groundH > 2.5;
    float side = floor(vFacW.x * 0.02) + floor(vFacW.z * 0.02) * 7.0;
    bool shops = tallGround && r2 + 0.12 * fHash1(wallL) > 0.42 && wallL > 7.0;
    float bi = floor((P.x - margin) / bay);
    float fi = ground ? -1.0 : floor((P.y - groundH) / fh);
    vec2 q; // metres from the window centre
    vec2 halfW = win * 0.5;
    float id = fHash(vec2(bi + seed * 911.0, fi * 7.0 + floor(wallL * 3.0)));
    bool open = nB > 0.0 && bi >= 0.0 && bi < nB && win.x > 0.5 && win.y > 0.5;
    bool shopWin = false;
    bool door = false;
    q.x = (P.x - margin) - (bi + 0.5) * bay;
    if (ground) {
      if (!tallGround) open = false;
      else if (shops) {
        shopWin = true;
        recess = 0.16;
        halfW = vec2(bay * 0.5 - 0.20, (groundH - 1.55) * 0.5);
        q.y = P.y - 0.45 - halfW.y;
        door = mod(bi + floor(seed * 5.0), 3.0) > 1.5;
        if (door) { halfW.x = min(halfW.x, 0.95); halfW.y = (groundH - 1.12) * 0.5; q.y = P.y - 0.05 - halfW.y; }
      } else {
        door = mod(bi + floor(seed * 7.0), 6.0) < 0.5 && nB > 2.0;
        halfW = vec2(win.x * 0.5, 0.82);
        q.y = P.y - 1.95;
        if (door) { halfW = vec2(0.72, 1.35); q.y = P.y - 0.12 - halfW.y; }
      }
    } else {
      open = open && fi < nF;
      q.y = P.y - groundH - fi * fh - (style == 3 ? fh * 0.5 : 0.85 + halfW.y);
      if (dormer) q.y = P.y - 40.0 - 0.60;
      // Blank stairwell bays and an odd bricked-up window.
      if (!dormer && style != 3 && fHash1(bi * 3.7 + seed * 77.0) > 0.965) open = false;
    }

    // --- Wall dressing -------------------------------------------------------------------------------------
    if (style == 3) {
      // Cladding panels with open joints.
      vec2 pj = abs(fract(vec2(P.x / (bay * 0.5), (P.y - groundH) / fh)) - 0.5);
      vec2 pw = vec2(px.x / (bay * 0.5), px.y / fh);
      float joint = max(smoothstep(0.5 - 0.010 - pw.x, 0.5 - 0.004, pj.x), smoothstep(0.5 - 0.006 - pw.y, 0.5 - 0.002, pj.y));
      wallCol *= 1.0 - 0.55 * joint * clamp(1.0 - aa * 6.0, 0.25, 1.0);
      wallCol *= 0.94 + 0.12 * fHash(floor(vec2(P.x / (bay * 0.5), (P.y - groundH) / fh)));
    }
    if (style == 0 && tallGround) {
      // Banded ground floor under a string course.
      if (ground && r4 > 0.35 && P.y > 0.75) {
        float g = abs(fract((P.y - 0.75) / 0.46) - 0.5) * 0.46;
        float cut = smoothstep(0.23 - 0.022 - px.y, 0.23 - 0.012, g);
        wallCol = mix(wallCol, trimCol * 0.92, 0.35) * (1.0 - 0.45 * cut * clamp(1.0 - px.y * 8.0, 0.2, 1.0));
        wallN.y += cut * 0.8 * sign(fract((P.y - 0.75) / 0.46) - 0.5);
      }
      float band = abs(P.y - groundH + 0.02) - 0.15;
      float inBand = 1.0 - smoothstep(-px.y, px.y, band);
      wallCol = mix(wallCol, trimCol, inBand);
      wallCol *= 1.0 - 0.45 * smoothstep(0.30, 0.0, groundH - 0.17 - P.y) * step(P.y, groundH - 0.17);
      wallN.y += inBand * smoothstep(0.06, 0.15, P.y - groundH + 0.02) * 0.9;
    }
    if (style == 2) {
      // Corner boards and a plank band between floors.
      float edgeD = min(P.x, wallL - P.x);
      float cb = 1.0 - smoothstep(0.17 - px.x, 0.17 + px.x, edgeD);
      float fb = tallGround ? 0.0 : 0.0;
      if (nF > 1.5 && !dormer) { float m = abs(mod(P.y - groundH + fh * 0.5, fh) - fh * 0.5); fb = (P.y > groundH + 1.0 && P.y < wallH - topBand - 1.0) ? 1.0 - smoothstep(0.10 - px.y, 0.10 + px.y, m) : 0.0; }
      float k = max(cb, fb);
      wallCol = mix(wallCol, trimCol * (0.94 + 0.08 * speck), k);
      wallN = mix(wallN, vec3(0.0, 0.0, 1.0), k * 0.8);
    }
    if (style == 1 && !ground) {
      // Pale concrete floor bands on some brick blocks.
      if (r4 > 0.6) {
        float m = abs(mod(P.y - groundH + fh * 0.5, fh) - fh * 0.5);
        float fb = 1.0 - smoothstep(0.11 - px.y, 0.11 + px.y, m);
        wallCol = mix(wallCol, trimCol, fb);
        wallN = mix(wallN, vec3(0.0, 0.0, 1.0), fb);
      }
    }
    // Stone plinth.
    if (!dormer) {
      float plinthTop = style == 2 ? 0.55 : 0.62;
      float plinth = 1.0 - smoothstep(plinthTop - px.y, plinthTop + px.y, P.y);
      if (plinth > 0.0 && !(shops && open && abs(q.x) < halfW.x + 0.02 && P.y > 0.45)) {
        float bx = P.x / 1.15 + fHash(vec2(floor(P.y / 0.4), seed)) ;
        float sj = smoothstep(0.5 - 0.012 - px.x, 0.5, abs(fract(bx) - 0.5));
        vec3 stone = vec3(0.17, 0.165, 0.16) * (0.75 + 0.5 * fHash(vec2(floor(bx), seed * 13.0))) * (0.8 + 0.4 * sNoise(P * 11.0));
        stone *= 1.0 - 0.5 * sj;
        wallCol = mix(wallCol, stone, plinth);
        wallN = mix(wallN, normalize(vec3((sNoise(P * 23.0) - 0.5) * 0.4, (sNoise(P * 23.0 + 7.0) - 0.5) * 0.4 + 0.5 * smoothstep(plinthTop - 0.07, plinthTop, P.y), 1.0)), plinth);
      }
    }

    // --- Openings ------------------------------------------------------------------------------------------
    if (open) {
      float dOut = sdBox2(q, halfW);
      // Surround, hood and sill in the wall plane.
      if (!shopWin && style != 3) {
        float tw = style == 2 ? 0.13 : style == 1 ? 0.0 : (r3 > 0.4 ? 0.15 : 0.0);
        if (tw > 0.0) {
          float tr = 1.0 - smoothstep(tw - aa, tw + aa, dOut);
          wallCol = mix(wallCol, trimCol, tr);
          wallN = mix(wallN, vec3(0.0, 0.0, 1.0), tr * 0.8);
          float rim = smoothstep(0.03 + aa, 0.0, abs(dOut - tw));
          wallCol *= 1.0 - 0.25 * rim * clamp(1.0 - aa * 10.0, 0.0, 1.0);
        }
        bool fancy = style == 2 || (style == 0 && r3 > 0.62 && !ground);
        if (fancy && !dormer) {
          float hoodY = q.y - halfW.y - tw - 0.10;
          float hoodX = abs(q.x) - halfW.x - tw - 0.09;
          float hood = (1.0 - smoothstep(-px.y, px.y, abs(hoodY) - 0.075)) * (1.0 - smoothstep(-px.x, px.x, hoodX));
          wallCol = mix(wallCol, trimCol * (hoodY > 0.02 ? 1.08 : 0.86), hood);
          wallCol *= 1.0 - 0.5 * smoothstep(0.24, 0.0, -hoodY - 0.075) * step(hoodY, -0.075) * (1.0 - smoothstep(-px.x, px.x, hoodX));
        }
        float sillY = q.y + halfW.y + 0.04;
        float sill = (1.0 - smoothstep(-px.y, px.y, abs(sillY) - 0.04)) * (1.0 - smoothstep(-px.x, px.x, abs(q.x) - halfW.x - 0.08));
        wallCol = mix(wallCol, style == 1 ? vec3(0.33, 0.34, 0.35) : trimCol * 1.05, sill);
        wallN.y += sill * 0.6;
        // Water marks under the sill corners.
        float under = -sillY - 0.04;
        if (under > 0.0) {
          float run = smoothstep(0.10, 0.0, abs(abs(q.x) - halfW.x - 0.04)) + 0.4 * smoothstep(0.5, 0.9, sNoise(vec2(q.x * 9.0 + id * 31.0, 0.0)));
          wallCol *= 1.0 - 0.32 * run * exp(-under * 1.6) * step(abs(q.x), halfW.x + 0.14) * (0.5 + 0.5 * sNoise(vec2(q.x * 40.0, q.y * 0.7)));
          wallCol *= 1.0 - 0.28 * smoothstep(0.14, 0.0, under) * step(abs(q.x), halfW.x + 0.08);
        }
      }

      float inside = 1.0 - smoothstep(-aa * 0.75, aa * 0.75, dOut);
      if (inside > 0.001) {
        // Follow the view ray into the recess: either the side of the opening or the window plane.
        vec2 slope = ray.xy / ray.z;
        vec2 hit = q + slope * recess;
        vec2 over = abs(hit) - halfW;
        vec3 inCol;
        vec3 inN = vec3(0.0, 0.0, 1.0);
        float inRough = 0.8;
        float inGlass = 0.0;
        vec3 inEmit = vec3(0.0);
        float inSun = 1.0;
        float inAO = 0.75;
        #if NUM_DIR_LIGHTS > 0
          vec3 sd = directionalLights[0].direction;
          vec3 sunW = vec3(dot(sd, fT), dot(sd, fU), dot(sd, fN));
        #else
          vec3 sunW = vec3(0.0, 0.3, 1.0);
        #endif
        if (max(over.x, over.y) > 0.0) {
          // Reveal.
          bool sideways = over.x / max(abs(slope.x), 1e-3) > over.y / max(abs(slope.y), 1e-3);
          inN = sideways ? vec3(-sign(hit.x), 0.0, 0.05) : vec3(0.0, -sign(hit.y), 0.05);
          inCol = (style == 3 || shopWin) ? vec3(0.06) : mix(cleanWall, trimCol, 0.5);
          if (!sideways && hit.y < 0.0) inCol = trimCol * 0.9;
          inAO = 0.55;
        } else {
          // Sun reaching the window plane past the edges of the opening.
          vec2 sq = hit + sunW.xy / max(sunW.z, 0.03) * recess;
          float sd2 = sdBox2(sq, halfW);
          inSun = sunW.z > 0.0 ? 1.0 - smoothstep(-0.02 - aa, 0.02 + aa, sd2) : 0.0;
          float dIn = -sdBox2(hit, halfW);
          inAO = 0.55 + 0.45 * smoothstep(0.0, 0.18, dIn);
          float fw = shopWin ? 0.06 : style == 3 ? 0.055 : 0.075;
          float fr = smoothstep(fw + aa, fw - aa, dIn);
          float bars = 1e3;
          if (shopWin) {
            if (!door) bars = min(bars, abs(abs(hit.x) - halfW.x * 0.34) - 0.028);
            bars = min(bars, abs(hit.y - halfW.y + 0.62) - 0.03);
          } else if (style == 3) {
            bars = min(abs(hit.x - halfW.x * (id > 0.5 ? 0.36 : -0.36)) - 0.03, abs(hit.y + halfW.y - 0.55) - 0.025);
          } else if (style == 1) {
            bars = abs(hit.x - halfW.x * (fHash1(seed * 3.0 + 6.0) > 0.5 ? 0.34 : 0.0)) - 0.04;
            if (r2 > 0.5) bars = min(bars, max(abs(hit.x + halfW.x * 0.42) - 0.03, -1.0));
          } else {
            bars = min(abs(hit.x) - 0.042, abs(hit.y - halfW.y * 0.36) - 0.035);
            if (style == 2 && r4 > 0.5) bars = min(bars, abs(hit.y + halfW.y * 0.32) - 0.014);
          }
          fr = max(fr, 1.0 - smoothstep(-aa * 0.8, aa * 0.8, bars));
          // Thin bars never vanish completely, they fade into the glass average.
          vec3 fc = shopWin ? mix(vec3(0.05), frameCol, step(0.6, r3)) : frameCol;
          bool panelDoor = door && !shopWin && hit.y < halfW.y * 0.42;
          if (panelDoor) {
            vec2 dp = abs(vec2(abs(hit.x) - halfW.x * 0.5, mod(hit.y + halfW.y, 0.85) - 0.42)) - vec2(halfW.x * 0.33, 0.30);
            float pan = smoothstep(0.02 + aa, 0.0, abs(max(dp.x, dp.y)));
            fc = mix(vec3(0.16, 0.07, 0.035), vec3(0.05, 0.09, 0.07), step(0.5, r4)) * (1.0 - 0.45 * pan) * (0.85 + 0.3 * sNoise(vec2(hit.x * 40.0, hit.y * 2.0)));
            fr = 1.0;
          }
          float gx = floor((hit.x + halfW.x) / max(halfW.x, 0.1));
          paneId = id * 57.0 + gx * 3.1 + step(halfW.y * 0.36, hit.y) * 5.0;
          float roomId = id * 91.7 + seed * 13.0;
          float litR = fHash1(roomId * 1.31);
          float lit = shopWin ? step(0.18, fHash1(floor(bi / 3.0) + seed * 51.0)) : step(1.0 - uLit, litR);
          if (style == 3) lit = step(1.0 - min(0.9, uLit * 1.4), litR);
          vec3 room = roomColor(hit, ray, halfW, shopWin ? floor(bi / 3.0) + seed * 71.0 : roomId, lit, shopWin);
          inCol = mix(vec3(0.012), fc, fr);
          inGlass = 1.0 - fr;
          inEmit = room * (1.0 - fr);
          inRough = mix(0.04, 0.55, fr);
          inN = normalize(mix(vec3((fHash1(paneId) - 0.5) * 0.022, (fHash1(paneId + 3.0) - 0.5) * 0.022, 1.0), vec3(0.0, 0.0, 1.0), fr));
        }
        wallCol = mix(wallCol, inCol, inside);
        wallN = mix(wallN, inN, inside);
        facRough = mix(facRough, inRough, inside);
        facGlass = inGlass * inside;
        facEmit = inEmit * inside;
        facSun = mix(1.0, inSun, inside);
        facAO = mix(1.0, inAO, inside);
      }
    }

    // Shop signs: letters on a fascia above the glass.
    if (shops && ground && P.y > groundH - 1.04 && P.y < groundH - 0.22) {
      float unit = floor(bi / 3.0);
      float unitN = min(3.0, nB - unit * 3.0);
      float cx = margin + (unit * 3.0 + unitN * 0.5) * bay;
      float who = fHash1(unit * 7.7 + seed * 131.0);
      vec2 sp = vec2(P.x - cx, P.y - (groundH - 0.63));
      float board = 1.0 - smoothstep(-aa, aa, sdBox2(sp, vec2(unitN * bay * 0.5 - 0.18, 0.31)));
      vec3 bc = who < 0.3 ? vec3(0.035, 0.05, 0.045) : who < 0.5 ? vec3(0.22, 0.03, 0.03) : who < 0.72 ? vec3(0.03, 0.055, 0.11) : vec3(0.055, 0.05, 0.047);
      if (bi >= 0.0 && bi < nB) {
        wallCol = mix(wallCol, bc, board);
        wallN = mix(wallN, vec3(0.0, 0.0, 1.0), board);
        facRough = mix(facRough, 0.42, board);
        float rowI = floor(who * 15.99);
        vec2 suv = vec2(sp.x / 7.4 + 0.5, 0.5 - sp.y / 0.46);
        if (suv.x > 0.0 && suv.x < 1.0 && suv.y > 0.02 && suv.y < 0.98) {
          float ink = textureGrad(uSigns, vec2(suv.x, (rowI + suv.y) / 16.0), vec2(px.x / 7.4, 0.0), vec2(0.0, px.y / 0.46 / 16.0)).r;
          vec3 ic = who * 7.0 - floor(who * 7.0) > 0.35 ? vec3(0.95, 0.88, 0.72) : vec3(0.95, 0.62, 0.22);
          wallCol = mix(wallCol, ic * 0.8, ink * board);
          facEmit += ic * ink * board * (0.10 + uLitGain * 0.75);
        }
      }
    }

    // Soot under the cornice and splash dirt at the bottom.
    if (!dormer) {
      float streak = sNoise(vec2(P.x * 3.1 + seed * 91.0, P.y * 0.12)) * sNoise(vec2(P.x * 11.0, P.y * 0.3 + 4.0));
      wallCol *= 1.0 - (1.0 - facGlass) * 0.42 * streak * smoothstep(3.2, 0.0, wallH - 0.5 - P.y);
      wallCol *= mix(1.0, 0.62 + 0.38 * smoothstep(0.0, 1.5, P.y + (speck - 0.5) * 1.6), (1.0 - facGlass) * 0.9);
      facAO *= 0.45 + 0.55 * smoothstep(0.0, 0.9, wallH - 0.5 - P.y);
    }
  }
  wallCol *= mix(1.0, 0.82 + 0.36 * speck, 1.0 - facGlass);
  diffuseColor.rgb = wallCol;
`;

export function createFacadeMaterial(mat: THREE.MeshStandardMaterial, lib: SurfaceLibrary, anisotropy: number): FacadeUniforms {
  const uniforms: FacadeUniforms = {
    uPlasterCol: { value: lib.get('plaster').col },
    uPlasterNor: { value: lib.get('plaster').nor },
    uBrickCol: { value: lib.get('brick').col },
    uBrickNor: { value: lib.get('brick').nor },
    uBoardCol: { value: lib.get('boards').col },
    uBoardNor: { value: lib.get('boards').nor },
    uSigns: { value: makeSignAtlas(anisotropy) },
    uLit: { value: 0.3 },
    uLitGain: { value: 1 },
    uRoomDay: { value: 0.35 },
  };
  mat.color.set('#ffffff');
  mat.roughness = 1;
  mat.metalness = 0;
  mat.envMapIntensity = 1;
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute vec2 uv1;
        attribute vec2 uv2;
        varying vec3 vFacW;
        varying vec2 vFac;
        flat varying vec4 vFacInfo;`
      )
      .replace(
        '#include <uv_vertex>',
        `#include <uv_vertex>
        vFacW = (modelMatrix * vec4(position, 1.0)).xyz;
        // The exporter stores v as 1 - v.
        vFac = vec2(uv.x, 1.0 - uv.y);
        vFacInfo = vec4(uv1.x, 1.0 - uv1.y, uv2.x, 1.0 - uv2.y);`
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FACADE_GLSL}`)
      .replace('#include <map_fragment>', `${FACADE_MAIN}\n#include <map_fragment>`)
      .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = clamp(facRough, 0.04, 1.0);')
      .replace(
        '#include <normal_fragment_maps>',
        `if (!flatTop) normal = normalize(fT * wallN.x + fU * wallN.y + fN * max(wallN.z, 0.05));
        #include <normal_fragment_maps>`
      )
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += facEmit;')
      .replace(
        '#include <lights_fragment_end>',
        /* glsl */ `#include <lights_fragment_end>
        reflectedLight.directDiffuse *= facSun;
        reflectedLight.directSpecular *= mix(1.0, facSun, 1.0 - facGlass);
        reflectedLight.indirectDiffuse *= facAO;
        if (facGlass > 0.0) {
          // Low reflections meet the houses across the street, not the open sky.
          vec3 rw = inverseTransformDirection(reflect(-geometryViewDir, normal), viewMatrix);
          float skyline = 0.20 + 0.22 * sNoise(vec2(atan(rw.z, rw.x) * 5.0 + floor(vFacW.x * 0.03), 3.0)) - clamp(vFacW.y - 12.0, 0.0, 14.0) * 0.02;
          float open = smoothstep(skyline - 0.03, skyline + 0.03, rw.y);
          vec3 opposite = vec3(0.10, 0.085, 0.075) * uRoomDay * (0.7 + 0.6 * sNoise(rw.xz * 9.0));
          float fres = 0.05 + 0.95 * pow(1.0 - clamp(dot(geometryViewDir, normal), 0.0, 1.0), 5.0);
          vec3 refl = mix(opposite * fres * 6.0, reflectedLight.indirectSpecular * 1.7, open);
          reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, refl, facGlass);
          totalEmissiveRadiance *= 1.0 - fres * 0.8 * facGlass;
        } else reflectedLight.indirectSpecular *= facAO * 0.5;`
      );
  };
  mat.customProgramCacheKey = () => 'facade';
  mat.needsUpdate = true;
  return uniforms;
}
