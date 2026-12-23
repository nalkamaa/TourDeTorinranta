import * as THREE from 'three';

const SIZE = 512;
/** Beyond this the exact distance no longer matters (m). */
const FAR = 48;

/**
 * Distance from the middle of the circuit, seen from above, as a small texture. The ground shader uses it to lay
 * pavements, kerbs and parking lanes along the streets without any extra geometry.
 */
export function bakeStreetField(points: Array<{ pos: [number, number, number] }>): { map: THREE.DataTexture; area: THREE.Vector4 } {
  const box = new THREE.Box2().makeEmpty();
  for (const p of points) box.expandByPoint(new THREE.Vector2(p.pos[0], p.pos[2]));
  box.expandByScalar(FAR + 4);
  const size = box.getSize(new THREE.Vector2());
  const cellX = size.x / SIZE;
  const cellZ = size.y / SIZE;
  const dist = new Float32Array(SIZE * SIZE).fill(FAR);
  for (let i = 0; i < points.length; i++) {
    const a = points[i].pos;
    const b = points[(i + 1) % points.length].pos;
    const ex = b[0] - a[0];
    const ez = b[2] - a[2];
    const len2 = ex * ex + ez * ez || 1;
    const x0 = Math.max(0, Math.floor((Math.min(a[0], b[0]) - FAR - box.min.x) / cellX));
    const x1 = Math.min(SIZE - 1, Math.ceil((Math.max(a[0], b[0]) + FAR - box.min.x) / cellX));
    const z0 = Math.max(0, Math.floor((Math.min(a[2], b[2]) - FAR - box.min.y) / cellZ));
    const z1 = Math.min(SIZE - 1, Math.ceil((Math.max(a[2], b[2]) + FAR - box.min.y) / cellZ));
    for (let z = z0; z <= z1; z++) {
      const pz = box.min.y + (z + 0.5) * cellZ - a[2];
      for (let x = x0; x <= x1; x++) {
        const px = box.min.x + (x + 0.5) * cellX - a[0];
        const t = Math.max(0, Math.min(1, (px * ex + pz * ez) / len2));
        const d = Math.hypot(px - ex * t, pz - ez * t);
        const k = z * SIZE + x;
        if (d < dist[k]) dist[k] = d;
      }
    }
  }
  const data = new Uint16Array(SIZE * SIZE);
  for (let i = 0; i < data.length; i++) data[i] = THREE.DataUtils.toHalfFloat(dist[i]);
  const map = new THREE.DataTexture(data, SIZE, SIZE, THREE.RedFormat, THREE.HalfFloatType);
  map.minFilter = map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  return { map, area: new THREE.Vector4(box.min.x, box.min.y, 1 / size.x, 1 / size.y) };
}

/** Lays out the town's ground: pavement, granite kerb, asphalt with a parking lane, pavement, then yards of setts, asphalt and grass. */
export const STREET_GROUND_GLSL = /* glsl */ `
  float sd = texture2D(uStreetDist, (vSurfW.xz - uStreetArea.xy) * uStreetArea.zw).r;
  float sw = fwidth(sd) + 0.01;
  vec2 gp = mat2(0.8337, 0.5522, -0.5522, 0.8337) * vSurfW.xz;
  vec3 slabCol = texture2D(uSlab, gp / 2.2).rgb * vec3(1.20, 1.15, 1.10);
  vec3 tarCol = texture2D(uTar, vSurfW.xz / 4.3).rgb * vec3(1.55, 1.58, 1.66);
  tarCol *= 0.82 + 0.36 * sFbm(vSurfW.xz * 0.21);

  // Blocks behind the street: some paved, some asphalt yards, some lawns, each with a stone edge.
  vec2 bq = (gp + vec2(11.0, 7.0)) / vec2(44.0, 31.0);
  vec2 bc = floor(bq);
  vec2 bf = (fract(bq) - 0.5) * vec2(44.0, 31.0);
  float yardE = min(19.5 - abs(bf.x), 13.0 - abs(bf.y)) ;
  yardE = min(yardE, sd - 23.5);
  // Only whole blocks: slivers beside the street or the water stay paved.
  vec2 bm = (bc + 0.5) * vec2(44.0, 31.0) - vec2(11.0, 7.0);
  vec2 bw0 = vec2(0.8337 * bm.x + 0.5522 * bm.y, -0.5522 * bm.x + 0.8337 * bm.y);
  float sdMid = texture2D(uStreetDist, (bw0 - uStreetArea.xy) * uStreetArea.zw).r;
  float pickYard = sHash(bc + 2.7) * step(31.0, sdMid);
  float yw = fwidth(yardE) + 0.01;
  float yard = smoothstep(-yw, yw, yardE) * step(0.34, pickYard);
  bool lawn = pickYard > 0.68;
  vec3 yardCol = lawn ? texture2D(uLawn, vSurfW.xz / 2.8).rgb * vec3(1.0, 1.12, 0.66) * (0.8 + 0.4 * sFbm(vSurfW.xz * 0.4)) : tarCol * 1.08;
  if (!lawn) {
    // Two double rows of parking bays.
    float row = abs(abs(bf.y) - 6.0);
    float lw = fwidth(bf.x) + 0.01;
    float bay = 1.0 - smoothstep(0.05, 0.05 + lw, abs(fract(bf.x / 2.6 + 0.5) - 0.5) * 2.6);
    float mid = 1.0 - smoothstep(0.05, 0.05 + lw, row);
    float paint = max(bay * step(row, 5.0) * step(abs(bf.y), 11.0), mid) * step(abs(bf.x), 16.95) * (0.05 / (0.05 + lw)) * 1.6;
    yardCol = mix(yardCol, vec3(0.55), clamp(paint, 0.0, 1.0) * (0.5 + 0.4 * sNoise(vSurfW.xz * 3.0)));
  }
  diffuseColor.rgb = mix(diffuseColor.rgb, yardCol, yard);
  float edging = (1.0 - smoothstep(0.10, 0.10 + yw, abs(yardE + 0.10))) * step(0.34, pickYard);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.30, 0.29, 0.275), edging);

  // The street running beside the circuit.
  float tar = smoothstep(10.70 - sw, 10.70 + sw, sd) * (1.0 - smoothstep(17.60 - sw, 17.60 + sw, sd));
  float slab = 1.0 - smoothstep(20.9 - sw, 20.9 + sw, sd);
  vec3 street = mix(slabCol, tarCol, tar);
  // Oil under the parked cars, dirt in the gutters.
  float spot = smoothstep(0.66, 0.86, sNoise(vSurfW.xz * 0.9 + 3.0)) * smoothstep(1.3, 0.4, abs(sd - 12.2));
  street *= 1.0 - 0.45 * spot * tar;
  street *= 1.0 - 0.35 * tar * (smoothstep(0.7, 0.0, sd - 10.7) + smoothstep(0.7, 0.0, 17.6 - sd));
  // Manhole covers.
  vec2 mc = floor(gp / 13.0);
  vec2 mf = (fract(gp / 13.0) - 0.5) * 13.0 - (vec2(sHash(mc), sHash(mc + 4.4)) - 0.5) * 9.0;
  float md = length(mf);
  float mw = fwidth(md) + 0.004;
  float lid = 1.0 - smoothstep(0.33 - mw, 0.33 + mw, md);
  float ribs = 0.75 + 0.25 * step(0.5, fract(mf.x * 14.0)) * step(0.5, fract(mf.y * 14.0));
  street = mix(street, vec3(0.055, 0.052, 0.05) * ribs, lid * tar * step(0.35, sHash(mc + 8.0)));
  // Granite kerbstones with a shaded face towards the road.
  float k1 = 1.0 - smoothstep(0.14 - sw, 0.14 + sw, abs(sd - 10.56));
  float k2 = 1.0 - smoothstep(0.14 - sw, 0.14 + sw, abs(sd - 17.74));
  street = mix(street, vec3(0.34, 0.325, 0.31) * (0.85 + 0.3 * sNoise(vSurfW.xz * 1.1)), max(k1, k2));
  float shade = (1.0 - smoothstep(0.05, 0.05 + sw, abs(sd - 10.75))) + (1.0 - smoothstep(0.05, 0.05 + sw, abs(sd - 17.55)));
  street *= 1.0 - 0.55 * clamp(shade, 0.0, 1.0);
  diffuseColor.rgb = mix(diffuseColor.rgb, street, slab);
  surfBump = mix(mix(1.0, 0.15, yard), mix(0.25, 0.12, tar), slab);
  surfRough = mix(surfRough, 1.0, slab);
`;
