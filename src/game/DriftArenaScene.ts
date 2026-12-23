import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { ARENA_HALF_WIDTH, ARENA_PAD_Y, CAUSEWAY_QUAY, ClipPoint, DriftArenaLayout, arenaToWorld, worldToArena } from './DriftArena';
import { LAMP_HEAD_LOCAL } from './NightLighting';
import type { TrackSpline } from './TrackSpline';

/** Signature colour of each drift zone (wall stripes, ground chevrons, gate banners, HUD). */
export const ZONE_COLORS = ['#ff3d8b', '#22d3ee', '#ffb020', '#7cf25a', '#a78bfa'];

export interface ArenaMaterials {
  asphalt: THREE.MeshStandardMaterial | null;
  barrier: THREE.MeshStandardMaterial | null;
  seawall: THREE.MeshStandardMaterial | null;
  /** Quay paving for the pad apron and causeway (falls back to a light concrete). */
  ground?: THREE.MeshStandardMaterial | null;
}

function canvasTexture(w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  draw(c.getContext('2d')!);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function ribbonPoint(track: TrackSpline, i: number, lateral: number, y: number): THREE.Vector3 {
  const p = track.points[i];
  const r = track.rights[i];
  return new THREE.Vector3(p.x + r.x * lateral, y, p.z + r.z * lateral);
}

/**
 * Build a strip that follows the track between sample indices [from, to] (inclusive, wrapping),
 * with a cross-section given as (lateral, height) pairs ordered by increasing lateral (faces then point up /
 * toward the course). from === to builds the whole closed loop.
 * UV u runs across the profile (0..1), v along the track (metres * vScale).
 */
function trackStrip(
  track: TrackSpline,
  from: number,
  to: number,
  profile: (i: number) => Array<[number, number]>,
  vScale: number,
  color?: (i: number, k: number) => THREE.Color
): THREE.BufferGeometry {
  const n = track.count;
  const idx: number[] = [];
  if (from === to) {
    // Whole closed loop.
    for (let i = 0; i < n; i++) idx.push(i);
    idx.push(0);
  } else {
    for (let i = from; ; i = (i + 1) % n) {
      idx.push(i);
      if (i === to) break;
    }
  }
  const cols = profile(idx[0]).length;
  const pos: number[] = [];
  const uv: number[] = [];
  const col: number[] = [];
  let v = 0;
  idx.forEach((i, row) => {
    if (row > 0) v += track.points[idx[row - 1]].distanceTo(track.points[i]);
    const prof = profile(i);
    prof.forEach(([lat, h], k) => {
      const q = ribbonPoint(track, i, lat, ARENA_PAD_Y + h);
      pos.push(q.x, q.y, q.z);
      uv.push(k / Math.max(1, cols - 1), v * vScale);
      if (color) {
        const c = color(i, k);
        col.push(c.r, c.g, c.b);
      }
    });
  });
  const index: number[] = [];
  for (let r = 0; r < idx.length - 1; r++) {
    for (let k = 0; k < cols - 1; k++) {
      const a = r * cols + k;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      index.push(a, b, c, b, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  if (color) g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

function indexAtS(track: TrackSpline, s: number): number {
  let i = 0;
  while (i < track.count - 1 && track.distances[i + 1] <= s) i++;
  return i;
}

interface ClipMarker {
  clip: ClipPoint;
  ringMat: THREE.MeshBasicMaterial;
  capMat: THREE.MeshStandardMaterial;
  base: THREE.Color;
  flash: number;
}

/**
 * Drift Academy scenery: harbour pad over the sea, asphalt course with painted edges, Jersey walls whose
 * stripes take the colour of each drift zone, chevron paint through the zones, zone gates with banners,
 * clipping-point posts and cones, a start gantry, floodlight masts and stacked shipping containers.
 */
export class DriftArenaScene {
  readonly group = new THREE.Group();
  readonly skidMarks: SkidMarks;
  private readonly clipMarkers: ClipMarker[] = [];
  private readonly zoneGlow: THREE.MeshBasicMaterial[] = [];
  private time = 0;

  constructor(
    private readonly track: TrackSpline,
    private readonly layout: DriftArenaLayout,
    mats: ArenaMaterials
  ) {
    this.group.name = 'DriftArena';
    const asphalt = mats.asphalt ?? new THREE.MeshStandardMaterial({ color: '#2a2c30', roughness: 0.9 });
    const barrierMat = mats.barrier ?? new THREE.MeshStandardMaterial({ color: '#8d8a84', roughness: 0.85 });
    const seawall = mats.seawall ?? new THREE.MeshStandardMaterial({ color: '#615c57', roughness: 0.85 });

    const ground = mats.ground ?? new THREE.MeshStandardMaterial({ color: '#8a847c', roughness: 0.92 });
    this.buildPad(ground, seawall);
    this.buildCourse(asphalt);
    this.buildBarriers(barrierMat);
    this.buildZonePaint();
    this.buildGates();
    this.buildClipMarkers();
    this.buildStartGantry();
    this.buildFloodlights();
    this.buildContainers();
    this.buildCranes();
    this.skidMarks = new SkidMarks();
    this.group.add(this.skidMarks.mesh);

    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.receiveShadow = true;
      }
    });
  }

  /** Local-frame group (pad, infield props) placed at the arena origin and heading. */
  private localGroup(): THREE.Group {
    const g = new THREE.Group();
    g.position.set(this.layout.origin.x, 0, this.layout.origin.z);
    g.rotation.y = -this.layout.headingRad; // matches arenaToWorld (local x -> start straight)
    this.group.add(g);
    return g;
  }

  private buildPad(ground: THREE.MeshStandardMaterial, seawall: THREE.MeshStandardMaterial): void {
    const b = this.layout.localBounds;
    const m = 26;
    const x0 = b.minX - m;
    const x1 = b.maxX + m;
    const z0 = b.minZ - m;
    const z1 = b.maxZ + m;
    const r = 20;
    // Shape in (x, -z) so the extrusion, rotated upright, lands on local (x, z).
    const shape = new THREE.Shape();
    shape.moveTo(x0 + r, -z0);
    shape.lineTo(x1 - r, -z0);
    shape.quadraticCurveTo(x1, -z0, x1, -z0 - r);
    shape.lineTo(x1, -z1 + r);
    shape.quadraticCurveTo(x1, -z1, x1 - r, -z1);
    shape.lineTo(x0 + r, -z1);
    shape.quadraticCurveTo(x0, -z1, x0, -z1 + r);
    shape.lineTo(x0, -z0 - r);
    shape.quadraticCurveTo(x0, -z0, x0 + r, -z0);
    const depth = ARENA_PAD_Y + 2.2;
    // three r175 builds no lid faces when bevelEnabled is false, so use a zero-size bevel instead.
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth,
      bevelEnabled: true,
      bevelThickness: 0.001,
      bevelSize: 0,
      bevelSegments: 1,
      curveSegments: 6,
    });
    geo.rotateX(-Math.PI / 2);
    geo.translate(0, -2.2 - 0.03, 0);
    const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 0.09, uv.getY(i) * 0.09);
    // Pale quay paving around the dark, freshly laid course (same stone as the harbour front).
    const padTop = ground;
    const pad = new THREE.Mesh(geo, [padTop, seawall]);
    pad.name = 'DriftArena_Pad';
    this.localGroup().add(pad);

    // A granite causeway back to the quay (ends at the harbour bollards) so the pad reads as part of the harbour.
    const quay = worldToArena(CAUSEWAY_QUAY.x, CAUSEWAY_QUAY.z);
    const edgeX = Math.min(x1, Math.max(x0, quay.x));
    const edgeZ = Math.min(z1, Math.max(z0, quay.z));
    const dirX = quay.x - edgeX;
    const dirZ = quay.z - edgeZ;
    const run = Math.hypot(dirX, dirZ);
    if (run > 1) {
      const ux = dirX / run;
      const uz = dirZ / run;
      // Start well inside the pad (hidden under its slightly higher top) so the rounded corner leaves no gap.
      const inset = 24;
      const length = run + inset;
      const cWidth = 14;
      const cDepth = depth - 0.05;
      const causeway = new THREE.Mesh(
        new THREE.BoxGeometry(cWidth, cDepth, length),
        [seawall, seawall, padTop, seawall, seawall, seawall]
      );
      const cuv = causeway.geometry.getAttribute('uv') as THREE.BufferAttribute;
      for (let i = 0; i < cuv.count; i++) cuv.setXY(i, cuv.getX(i) * 1.2, cuv.getY(i) * (length / 12));
      causeway.position.set(
        edgeX - ux * inset + (ux * length) / 2,
        ARENA_PAD_Y - 0.05 - cDepth / 2,
        edgeZ - uz * inset + (uz * length) / 2
      );
      causeway.rotation.y = Math.atan2(ux, uz);
      causeway.name = 'DriftArena_Causeway';
      this.localGroup().add(causeway);
    }
  }

  private buildCourse(asphalt: THREE.MeshStandardMaterial): void {
    const t = this.track;
    const hw = ARENA_HALF_WIDTH;
    const n = t.count;
    const course = new THREE.Mesh(
      trackStrip(t, 0, 0, () => [[-hw, 0.012], [0, 0.03], [hw, 0.012]], 0.1),
      asphalt
    );
    course.name = 'DriftArena_Course';
    this.group.add(course);

    // Painted edge lines + dashed centre line, one draw call.
    const lineMat = new THREE.MeshStandardMaterial({
      color: '#ece7da',
      roughness: 0.55,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const parts: THREE.BufferGeometry[] = [];
    for (const side of [-1, 1]) {
      const a = side * (hw - 0.45);
      const b2 = side * (hw - 0.2);
      parts.push(trackStrip(t, 0, 0, () => [[Math.min(a, b2), 0.02], [Math.max(a, b2), 0.02]], 0.1));
    }
    for (let i = 0; i < n; i += 4) {
      parts.push(trackStrip(t, i, Math.min(i + 1, n - 1), () => [[-0.1, 0.035], [0.1, 0.035]], 0.1));
    }
    const lines = new THREE.Mesh(mergeGeometries(parts.map((g) => g.toNonIndexed())), lineMat);
    lines.name = 'DriftArena_Lines';
    this.group.add(lines);

    // Red / white kerbs on the inside of every corner.
    const kerbMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, polygonOffset: true, polygonOffsetFactor: -1 });
    const kerbs: THREE.BufferGeometry[] = [];
    const red = new THREE.Color('#c8231c');
    const white = new THREE.Color('#f1ede4');
    let i = 0;
    while (i < n) {
      if (Math.abs(t.curvatures[i]) < 1e-3) {
        i++;
        continue;
      }
      const start = i;
      const sign = Math.sign(t.curvatures[i]);
      while (i < n && Math.sign(t.curvatures[i]) === sign && Math.abs(t.curvatures[i]) > 1e-3) i++;
      const end = Math.min(n - 1, i);
      const inner = sign > 0 ? -1 : 1; // inside of a left turn is the left (-lateral) side
      const lo = inner * (hw - 1.15);
      const hi = inner * (hw - 0.05);
      kerbs.push(
        trackStrip(
          t,
          start,
          end,
          () => (inner < 0 ? [[hi, 0.05], [lo, 0.025]] : [[lo, 0.025], [hi, 0.05]]),
          0.1,
          (k) => (Math.floor(t.distances[k] / 2) % 2 === 0 ? red : white)
        )
      );
    }
    if (kerbs.length) {
      const kerbMesh = new THREE.Mesh(mergeGeometries(kerbs.map((g) => g.toNonIndexed())), kerbMat);
      kerbMesh.name = 'DriftArena_Kerbs';
      this.group.add(kerbMesh);
    }
  }

  /** Is sample i on the outside wall of a drift zone? Returns the zone id or -1. */
  private zoneAt(i: number): number {
    const s = this.track.distances[i];
    return this.layout.zones.find((z) => s >= z.sStart && s < z.sEnd)?.id ?? -1;
  }

  private buildBarriers(barrierMat: THREE.MeshStandardMaterial): void {
    const t = this.track;
    const hw = ARENA_HALF_WIDTH;
    // Jersey wall profile (distance outward from the course edge, height).
    const prof: Array<[number, number]> = [
      [0, 0], [0.05, 0.08], [0.18, 0.33], [0.24, 0.82], [0.4, 0.82], [0.46, 0.33], [0.59, 0.08], [0.64, 0],
    ];
    const walls: THREE.BufferGeometry[] = [];
    for (const side of [-1, 1]) {
      const p = side < 0 ? [...prof].reverse() : prof;
      walls.push(trackStrip(t, 0, 0, () => p.map(([d, h]) => [side * (hw + d), h] as [number, number]), 0.25).toNonIndexed());
    }
    const wallMesh = new THREE.Mesh(mergeGeometries(walls), barrierMat);
    wallMesh.name = 'DriftArena_Walls';
    wallMesh.castShadow = true;
    this.group.add(wallMesh);

    // Painted band on the course-facing slope: zone colour / white on the zone's outside wall, red / white elsewhere.
    const zoneCols = ZONE_COLORS.map((c) => new THREE.Color(c));
    const red = new THREE.Color('#c8231c');
    const white = new THREE.Color('#f3efe6');
    const bands: THREE.BufferGeometry[] = [];
    for (const side of [-1, 1]) {
      const latAt = (h: number) => side * (hw + 0.18 + ((h - 0.33) / 0.49) * 0.06 - 0.014);
      const pr: Array<[number, number]> = side < 0 ? [[latAt(0.78), 0.78], [latAt(0.44), 0.44]] : [[latAt(0.44), 0.44], [latAt(0.78), 0.78]];
      bands.push(
        trackStrip(t, 0, 0, () => pr, 0.25, (i) => {
          const z = this.zoneAt(i);
          const outer = Math.sign(t.curvatures[i]) > 0 ? 1 : -1;
          const stripe = Math.floor(t.distances[i] / 3) % 2 === 0;
          if (z >= 0 && side === outer && Math.abs(t.curvatures[i]) > 1e-3) return stripe ? zoneCols[z] : white;
          return stripe ? red : white;
        }).toNonIndexed()
      );
    }
    const bandMesh = new THREE.Mesh(
      mergeGeometries(bands),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 })
    );
    bandMesh.name = 'DriftArena_WallPaint';
    this.group.add(bandMesh);
  }

  private buildZonePaint(): void {
    const t = this.track;
    const hw = ARENA_HALF_WIDTH;
    const chevrons = canvasTexture(128, 256, (ctx) => {
      ctx.clearRect(0, 0, 128, 256);
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      for (let k = 0; k < 2; k++) {
        const y = k * 128;
        ctx.beginPath();
        ctx.moveTo(0, y + 30);
        ctx.lineTo(64, y + 90);
        ctx.lineTo(128, y + 30);
        ctx.lineTo(128, y + 62);
        ctx.lineTo(64, y + 122);
        ctx.lineTo(0, y + 62);
        ctx.closePath();
        ctx.fill();
      }
    });
    chevrons.wrapS = THREE.RepeatWrapping;
    chevrons.wrapT = THREE.RepeatWrapping;
    const mat = new THREE.MeshStandardMaterial({
      map: chevrons,
      vertexColors: true,
      transparent: true,
      opacity: 0.78,
      roughness: 0.5,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
      emissive: new THREE.Color('#ffffff'),
      emissiveIntensity: 0.0,
    });
    const parts: THREE.BufferGeometry[] = [];
    for (const zone of this.layout.zones) {
      const col = new THREE.Color(ZONE_COLORS[zone.id]);
      const from = indexAtS(t, zone.sStart);
      const to = indexAtS(t, zone.sEnd - 0.5);
      parts.push(
        trackStrip(
          t,
          from,
          to,
          (i) => {
            const outer = t.curvatures[i] > 0 ? 1 : -1;
            const a = outer * (hw - 4.2);
            const b = outer * (hw - 0.7);
            return outer > 0 ? [[a, 0.04], [b, 0.04]] : [[b, 0.04], [a, 0.04]];
          },
          1 / 3.5,
          () => col
        ).toNonIndexed()
      );
    }
    const mesh = new THREE.Mesh(mergeGeometries(parts), mat);
    mesh.name = 'DriftArena_ZonePaint';
    mesh.renderOrder = 1;
    this.group.add(mesh);
  }

  private bannerTexture(title: string, sub: string, color: string): THREE.CanvasTexture {
    return canvasTexture(1024, 160, (ctx) => {
      const g = ctx.createLinearGradient(0, 0, 1024, 0);
      g.addColorStop(0, '#0b0f17');
      g.addColorStop(1, '#141b28');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 1024, 160);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1024, 10);
      ctx.fillRect(0, 150, 1024, 10);
      ctx.fillRect(0, 0, 18, 160);
      ctx.fillRect(1006, 0, 18, 160);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 64px "Inter", "Segoe UI", system-ui, sans-serif';
      ctx.fillText(title.toUpperCase(), 512, 66);
      ctx.fillStyle = color;
      ctx.font = '700 32px "Inter", "Segoe UI", system-ui, sans-serif';
      ctx.fillText(sub.toUpperCase(), 512, 122);
    });
  }

  /** Overhead gate across the course at sample i: two posts, a truss and a banner on both faces. */
  private addGate(i: number, title: string, sub: string, color: string, height = 5.6): void {
    const t = this.track;
    const hw = ARENA_HALF_WIDTH;
    const p = t.points[i];
    const tang = t.tangents[i];
    const yaw = Math.atan2(tang.x, tang.z);
    const gate = new THREE.Group();
    gate.position.set(p.x, ARENA_PAD_Y, p.z);
    gate.rotation.y = yaw;
    const span = 2 * (hw + 1.1);
    const steel = new THREE.MeshStandardMaterial({ color: '#2b2f36', roughness: 0.45, metalness: 0.7 });
    for (const sx of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.45, height + 0.6, 0.45), steel);
      post.position.set(sx * (span / 2), (height + 0.6) / 2, 0);
      post.castShadow = true;
      gate.add(post);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(span + 0.45, 0.5, 0.5), steel);
    beam.position.set(0, height + 0.35, 0);
    beam.castShadow = true;
    gate.add(beam);
    const tex = this.bannerTexture(title, sub, color);
    const bannerMat = new THREE.MeshStandardMaterial({
      map: tex,
      emissive: new THREE.Color('#ffffff'),
      emissiveMap: tex,
      emissiveIntensity: 0.35,
      roughness: 0.6,
      side: THREE.DoubleSide,
    });
    const banner = new THREE.Mesh(new THREE.PlaneGeometry(12.8, 2.0), bannerMat);
    banner.position.set(0, height - 0.75, 0);
    banner.rotation.y = Math.PI; // readable for cars driving toward the gate
    gate.add(banner);
    // Glow strip under the beam in the zone colour (bloom picks it up at night).
    const glowMat = new THREE.MeshBasicMaterial({ color, toneMapped: false });
    this.zoneGlow.push(glowMat);
    const glow = new THREE.Mesh(new THREE.BoxGeometry(span - 0.6, 0.08, 0.08), glowMat);
    glow.position.set(0, height + 0.06, 0.26);
    gate.add(glow);
    const glow2 = glow.clone();
    glow2.position.z = -0.26;
    gate.add(glow2);
    this.group.add(gate);
  }

  private buildGates(): void {
    for (const zone of this.layout.zones) {
      const i = indexAtS(this.track, zone.sStart);
      this.addGate(i, `${zone.id + 1} • ${zone.name}`, 'Drift Zone • Points ×2', ZONE_COLORS[zone.id]);
    }
  }

  private buildStartGantry(): void {
    this.addGate(0, 'Oulu Drift Academy', 'Slide • Clip • Combo', '#ff7a1a', 6.4);
    // Checkered timing line.
    const checker = canvasTexture(256, 32, (ctx) => {
      for (let x = 0; x < 16; x++) {
        for (let y = 0; y < 2; y++) {
          ctx.fillStyle = (x + y) % 2 === 0 ? '#f4f1ea' : '#111418';
          ctx.fillRect(x * 16, y * 16, 16, 16);
        }
      }
    });
    const mat = new THREE.MeshStandardMaterial({ map: checker, roughness: 0.6, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
    const line = new THREE.Mesh(new THREE.PlaneGeometry(ARENA_HALF_WIDTH * 2 - 0.6, 1.2), mat);
    line.rotation.x = -Math.PI / 2;
    const p = this.track.points[0];
    const tang = this.track.tangents[0];
    line.rotation.z = Math.atan2(-tang.x, -tang.z);
    line.position.set(p.x, ARENA_PAD_Y + 0.045, p.z);
    this.group.add(line);
  }

  private buildClipMarkers(): void {
    const coneGeo = this.coneGeometry();
    const coneMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55 });
    const conePositions: THREE.Vector3[] = [];
    const poleMat = new THREE.MeshStandardMaterial({ color: '#f2efe8', roughness: 0.5 });
    for (const clip of this.layout.clips) {
      const color = new THREE.Color(ZONE_COLORS[clip.zone]);
      const ringMat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(2.6, 3.0, 40), ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(clip.x, ARENA_PAD_Y + 0.05, clip.z);
      ring.renderOrder = 2;
      this.group.add(ring);
      const capMat = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.6, roughness: 0.3 });
      if (clip.kind === 'outer') {
        // Outer clip: a tall marker post beside the wall to swing the rear toward.
        const i = indexAtS(this.track, clip.s);
        const side = Math.sign(clip.lateral);
        const post = ribbonPoint(this.track, i, side * (ARENA_HALF_WIDTH + 0.95), 0);
        const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 3.4, 10), poleMat);
        pole.position.set(post.x, ARENA_PAD_Y + 1.7, post.z);
        pole.castShadow = true;
        this.group.add(pole);
        const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.34, 0.34, 0.6, 16), capMat);
        cap.position.set(post.x, ARENA_PAD_Y + 3.4, post.z);
        this.group.add(cap);
      } else {
        // Inner clip: a small cone triangle at the apex, the cap glows on the middle cone.
        const i = indexAtS(this.track, clip.s);
        const tg = this.track.tangents[i];
        for (const [a, b] of [[0, 0], [1.1, 0.7], [-1.1, 0.7]]) {
          const side = Math.sign(clip.lateral);
          const off = ribbonPoint(this.track, i, clip.lateral + side * (0.6 + b), 0);
          conePositions.push(new THREE.Vector3(off.x + tg.x * a, ARENA_PAD_Y, off.z + tg.z * a));
        }
        const cap = new THREE.Mesh(new THREE.SphereGeometry(0.16, 12, 8), capMat);
        const top = conePositions[conePositions.length - 3];
        cap.position.set(top.x, ARENA_PAD_Y + 0.82, top.z);
        this.group.add(cap);
      }
      this.clipMarkers.push({ clip, ringMat, capMat, base: color.clone(), flash: 0 });
    }

    // Entry cones beside every zone gate.
    for (const zone of this.layout.zones) {
      const i = indexAtS(this.track, zone.sStart + 4);
      for (const side of [-1, 1]) {
        const q = ribbonPoint(this.track, i, side * (ARENA_HALF_WIDTH - 0.6), 0);
        conePositions.push(new THREE.Vector3(q.x, ARENA_PAD_Y, q.z));
      }
    }
    const cones = new THREE.InstancedMesh(coneGeo, coneMat, conePositions.length);
    const m = new THREE.Matrix4();
    conePositions.forEach((p, k) => {
      m.makeTranslation(p.x, p.y, p.z);
      cones.setMatrixAt(k, m);
    });
    cones.castShadow = true;
    cones.name = 'DriftArena_Cones';
    this.group.add(cones);
  }

  private coneGeometry(): THREE.BufferGeometry {
    const cone = new THREE.ConeGeometry(0.2, 0.72, 16, 4).toNonIndexed();
    cone.translate(0, 0.36 + 0.04, 0);
    const base = new THREE.BoxGeometry(0.5, 0.04, 0.5).toNonIndexed();
    base.translate(0, 0.02, 0);
    const g = mergeGeometries([cone, base]);
    const pos = g.getAttribute('position');
    const cols: number[] = [];
    const orange = new THREE.Color('#ff5a10');
    const white = new THREE.Color('#f5f3ee');
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      const c = y > 0.36 && y < 0.54 ? white : orange;
      cols.push(c.r, c.g, c.b);
    }
    g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    g.computeVertexNormals();
    return g;
  }

  private buildFloodlights(): void {
    const poles: THREE.BufferGeometry[] = [];
    const heads: THREE.BufferGeometry[] = [];
    for (const lamp of this.layout.lamps) {
      const s = lamp.scale;
      const h = LAMP_HEAD_LOCAL.height * s;
      const f = LAMP_HEAD_LOCAL.forward * s;
      const fx = Math.cos(lamp.yaw);
      const fz = -Math.sin(lamp.yaw);
      const pole = new THREE.CylinderGeometry(0.12, 0.2, h + 0.4, 10);
      pole.translate(lamp.pos[0], lamp.pos[1] + (h + 0.4) / 2, lamp.pos[2]);
      poles.push(pole.toNonIndexed());
      const arm = new THREE.BoxGeometry(0.12, 0.12, f + 0.2);
      arm.rotateY(Math.atan2(fx, fz));
      arm.translate(lamp.pos[0] + (fx * f) / 2, lamp.pos[1] + h + 0.25, lamp.pos[2] + (fz * f) / 2);
      poles.push(arm.toNonIndexed());
      const head = new THREE.BoxGeometry(1.1, 0.22, 0.6);
      head.rotateY(Math.atan2(fx, fz));
      head.translate(lamp.pos[0] + fx * f, lamp.pos[1] + h + 0.12, lamp.pos[2] + fz * f);
      heads.push(head.toNonIndexed());
    }
    const poleMesh = new THREE.Mesh(
      mergeGeometries(poles),
      new THREE.MeshStandardMaterial({ color: '#59606a', roughness: 0.42, metalness: 0.75 })
    );
    poleMesh.castShadow = true;
    poleMesh.name = 'DriftArena_Masts';
    this.group.add(poleMesh);
    const headMesh = new THREE.Mesh(
      mergeGeometries(heads),
      new THREE.MeshStandardMaterial({ color: '#d9dde3', emissive: '#fff2d0', emissiveIntensity: 0.25, roughness: 0.3 })
    );
    headMesh.name = 'DriftArena_FloodHeads';
    this.group.add(headMesh);
  }

  private buildContainers(): void {
    // Corrugated container side: vertical ribs with light weathering.
    const tex = canvasTexture(256, 128, (ctx) => {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 256, 128);
      for (let x = 0; x < 256; x += 8) {
        ctx.fillStyle = 'rgba(0,0,0,0.16)';
        ctx.fillRect(x, 0, 3, 128);
        ctx.fillStyle = 'rgba(255,255,255,0.35)';
        ctx.fillRect(x + 4, 0, 1, 128);
      }
      ctx.fillStyle = 'rgba(0,0,0,0.12)';
      ctx.fillRect(0, 0, 256, 6);
      ctx.fillRect(0, 122, 256, 6);
      for (let k = 0; k < 40; k++) {
        ctx.fillStyle = `rgba(90,60,40,${Math.random() * 0.08})`;
        ctx.fillRect(Math.random() * 256, Math.random() * 128, 6 + Math.random() * 30, 2 + Math.random() * 10);
      }
    });
    const geo = new THREE.BoxGeometry(6.06, 2.59, 2.44);
    geo.translate(0, 1.295, 0);
    const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.62, metalness: 0.25 });
    const colors = ['#b5402c', '#1f5f8b', '#2f7d4f', '#d08a1e', '#6d6f73', '#8a2f4b'];
    // Rows of stacks along the edges of the pad and a few islands in the middle, clear of the course.
    const bounds = this.layout.localBounds;
    let seed = 20;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const quay = worldToArena(CAUSEWAY_QUAY.x, CAUSEWAY_QUAY.z);
    const placements: Array<{ x: number; z: number; yaw: number; y: number; color: string }> = [];
    const stack = (lx: number, lz: number, yawDeg: number, levels: number, clearance: number) => {
      if (lx < bounds.minX - 20 || lx > bounds.maxX + 20 || lz < bounds.minZ - 20 || lz > bounds.maxZ + 20) return;
      // Leave the way to the causeway open.
      const toQuay = Math.hypot(quay.x, quay.z) || 1;
      if ((lx * quay.x + lz * quay.z) / toQuay > 0 && Math.hypot(lx - Math.min(bounds.maxX + 20, Math.max(bounds.minX - 20, quay.x)), lz - Math.min(bounds.maxZ + 20, Math.max(bounds.minZ - 20, quay.z))) < 34) return;
      const w = arenaToWorld(lx, lz);
      const sample = this.track.projectPoint(new THREE.Vector3(w.x, 0, w.z));
      if (Math.abs(sample.lateralOffset) < ARENA_HALF_WIDTH + clearance) return;
      for (let l = 0; l < levels; l++) {
        placements.push({
          x: w.x,
          z: w.z,
          yaw: (yawDeg * Math.PI) / 180 - this.layout.headingRad + (rnd() - 0.5) * 0.02,
          y: ARENA_PAD_Y + l * 2.59,
          color: colors[Math.floor(rnd() * colors.length)],
        });
      }
    };
    for (let x = bounds.minX - 14; x < bounds.maxX + 14; x += 6.5) {
      for (const [z, row] of [[bounds.minZ - 17, 0], [bounds.maxZ + 17, 0], [bounds.maxZ + 14.3, 1]] as const) {
        if (Math.floor((x - bounds.minX) / 32) % 3 === 1) continue;
        if (rnd() < 0.82) stack(x, z, 0, 1 + Math.floor(rnd() * (row ? 2 : 3.2)), 9);
      }
    }
    for (let z = bounds.minZ - 8; z < bounds.maxZ + 8; z += 6.5) {
      if (Math.floor((z - bounds.minZ) / 26) % 2 === 1) continue;
      if (rnd() < 0.85) stack(bounds.maxX + 17, z, 90, 1 + Math.floor(rnd() * 3.2), 9);
    }
    const mx = (bounds.minX + bounds.maxX) / 2;
    const mz = (bounds.minZ + bounds.maxZ) / 2;
    for (const [ox, oz] of [[-34, -6], [6, 4], [30, -10]]) {
      for (let i = 0; i < 4; i++) for (let j = 0; j < 3; j++) if (rnd() < 0.8) stack(mx + ox + i * 6.4, mz + oz + j * 2.7, 0, 1 + Math.floor(rnd() * 2.3), 11);
    }
    const inst = new THREE.InstancedMesh(geo, mat, Math.max(1, placements.length));
    inst.count = placements.length;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const one = new THREE.Vector3(1, 1, 1);
    placements.forEach((p, k) => {
      q.setFromAxisAngle(up, p.yaw);
      m.compose(new THREE.Vector3(p.x, p.y, p.z), q, one);
      inst.setMatrixAt(k, m);
      inst.setColorAt(k, new THREE.Color(p.color));
    });
    inst.castShadow = true;
    inst.name = 'DriftArena_Containers';
    this.group.add(inst);
  }

  /** Two ship-to-shore cranes on the seaward edge give the harbour its skyline. */
  private buildCranes(): void {
    const b = this.layout.localBounds;
    const steel: THREE.BufferGeometry[] = [];
    const dark: THREE.BufferGeometry[] = [];
    const beam = (from: [number, number, number], to: [number, number, number], w: number, list = steel) => {
      const a = new THREE.Vector3(...from);
      const d = new THREE.Vector3(...to).sub(a);
      const g = new THREE.BoxGeometry(w, w, d.length());
      g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), d.clone().normalize()));
      g.translate(a.x + d.x / 2, a.y + d.y / 2, a.z + d.z / 2);
      list.push(g.toNonIndexed());
    };
    const y0 = ARENA_PAD_Y;
    for (const cx of [b.minX + (b.maxX - b.minX) * 0.28, b.minX + (b.maxX - b.minX) * 0.78]) {
      const z = b.maxZ + 17;
      for (const sx of [-8, 8]) {
        for (const sz of [-6.5, 6.5]) {
          beam([cx + sx, y0, z + sz], [cx + sx, y0 + 27, z + sz], 0.95);
          beam([cx + sx - 2.4, y0 + 0.6, z + sz], [cx + sx + 2.4, y0 + 0.6, z + sz], 1.0, dark);
        }
        beam([cx + sx, y0 + 11, z - 6.5], [cx + sx, y0 + 11, z + 6.5], 0.8);
        beam([cx + sx, y0 + 27, z - 6.5], [cx + sx, y0 + 27, z + 6.5], 0.9);
        beam([cx + sx, y0 + 11.4, z - 6.5], [cx + sx, y0 + 26.6, z + 6.5], 0.45);
      }
      for (const sz of [-6.5, 6.5]) beam([cx - 8, y0 + 27, z + sz], [cx + 8, y0 + 27, z + sz], 0.9);
      for (const sx of [-1.9, 1.9]) {
        beam([cx + sx, y0 + 28.6, z - 16], [cx + sx, y0 + 28.6, z + 40], 1.1);
        beam([cx + sx, y0 + 43, z + 1], [cx + sx, y0 + 29.2, z + 37], 0.26);
        beam([cx + sx, y0 + 43, z + 1], [cx + sx, y0 + 29.2, z + 20], 0.26);
        beam([cx + sx, y0 + 43, z + 1], [cx + sx, y0 + 29.2, z - 14], 0.26);
        beam([cx + sx * 2.4, y0 + 27, z - 5], [cx + sx, y0 + 43, z + 1], 0.6);
        beam([cx + sx * 2.4, y0 + 27, z + 6.5], [cx + sx, y0 + 43, z + 1], 0.6);
      }
      for (let k = -14; k < 40; k += 6) beam([cx - 1.9, y0 + 28.6, z + k], [cx + 1.9, y0 + 28.6, z + k], 0.35);
      const house = new THREE.BoxGeometry(5.6, 4.0, 8.5);
      house.translate(cx, y0 + 31.2, z - 9);
      steel.push(house.toNonIndexed());
      const cab = new THREE.BoxGeometry(2.4, 2.4, 2.8);
      cab.translate(cx, y0 + 26.4, z + 9);
      dark.push(cab.toNonIndexed());
    }
    for (const [list, color, name] of [[steel, '#2f5f8c', 'DriftArena_Cranes'], [dark, '#23272b', 'DriftArena_CraneParts']] as const) {
      const mesh = new THREE.Mesh(mergeGeometries(list), new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.2 }));
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = name;
      this.localGroup().add(mesh);
    }
  }

  /** Light up a clipping point after the car hits it. */
  flashClip(id: number): void {
    const marker = this.clipMarkers.find((c) => c.clip.id === id);
    if (marker) marker.flash = 1;
  }

  update(dt: number): void {
    this.time += dt;
    const green = new THREE.Color('#5dff8f');
    for (const m of this.clipMarkers) {
      if (m.flash > 0) m.flash = Math.max(0, m.flash - dt * 0.8);
      const pulse = 0.5 + 0.5 * Math.sin(this.time * 3 + m.clip.id);
      m.ringMat.color.copy(m.base).lerp(green, m.flash);
      m.ringMat.opacity = 0.4 + 0.25 * pulse + 0.35 * m.flash;
      m.capMat.emissive.copy(m.base).lerp(green, m.flash);
      m.capMat.emissiveIntensity = 0.5 + 0.4 * pulse + 1.6 * m.flash;
    }
  }
}

/**
 * Rubber left on the pad by sliding rear tyres: a ring buffer of quads (two tracks), one draw call,
 * vertex alpha fades with age so the oldest marks dissolve before they are reused.
 */
export class SkidMarks {
  readonly mesh: THREE.Mesh;
  private readonly maxSegs = 1400;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly age: Float32Array;
  private readonly strength: Float32Array;
  private cursor = 0;
  private readonly last: Array<THREE.Vector3 | null> = [null, null];
  private readonly geo: THREE.BufferGeometry;

  constructor() {
    this.pos = new Float32Array(this.maxSegs * 6 * 3);
    this.col = new Float32Array(this.maxSegs * 6 * 4);
    this.age = new Float32Array(this.maxSegs).fill(999);
    this.strength = new Float32Array(this.maxSegs);
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    this.geo.setAttribute('color', new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage));
    const mat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    this.mesh = new THREE.Mesh(this.geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.name = 'DriftArena_SkidMarks';
  }

  clear(): void {
    this.age.fill(999);
    this.col.fill(0);
    this.last[0] = null;
    this.last[1] = null;
    (this.geo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  }

  /**
   * Lay marks behind the rear wheels. `amount` 0..1 is how hard the tyres slide; below a threshold the
   * tracks break so separate drifts leave separate marks.
   */
  update(dt: number, carPos: THREE.Vector3, fwd: THREE.Vector3, right: THREE.Vector3, amount: number, y: number): void {
    const colAttr = this.geo.getAttribute('color') as THREE.BufferAttribute;
    const posAttr = this.geo.getAttribute('position') as THREE.BufferAttribute;
    let dirty = false;
    for (let k = 0; k < this.maxSegs; k++) {
      if (this.age[k] > 60) continue;
      this.age[k] += dt;
      if (this.age[k] > 22) {
        const a = Math.max(0, 1 - (this.age[k] - 22) / 38) * this.strength[k];
        for (let v = 0; v < 6; v++) this.col[(k * 6 + v) * 4 + 3] = a;
        dirty = true;
      }
    }
    if (amount < 0.3) {
      this.last[0] = null;
      this.last[1] = null;
    } else {
      for (let w = 0; w < 2; w++) {
        const side = w === 0 ? -0.79 : 0.79;
        const p = new THREE.Vector3(
          carPos.x - fwd.x * 1.22 + right.x * side,
          y,
          carPos.z - fwd.z * 1.22 + right.z * side
        );
        const prev = this.last[w];
        if (!prev) {
          this.last[w] = p;
          continue;
        }
        if (prev.distanceToSquared(p) < 0.25) continue;
        this.addSegment(prev, p, Math.min(0.75, 0.3 + amount * 0.5));
        this.last[w] = p;
        dirty = true;
      }
    }
    if (dirty) {
      colAttr.needsUpdate = true;
      posAttr.needsUpdate = true;
    }
  }

  private addSegment(a: THREE.Vector3, b: THREE.Vector3, alpha: number): void {
    const k = this.cursor;
    this.cursor = (this.cursor + 1) % this.maxSegs;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    const nx = (-dz / len) * 0.14;
    const nz = (dx / len) * 0.14;
    const verts = [
      [a.x - nx, a.y, a.z - nz],
      [b.x - nx, b.y, b.z - nz],
      [a.x + nx, a.y, a.z + nz],
      [a.x + nx, a.y, a.z + nz],
      [b.x - nx, b.y, b.z - nz],
      [b.x + nx, b.y, b.z + nz],
    ];
    verts.forEach((v, i) => {
      this.pos.set(v, (k * 6 + i) * 3);
      this.col.set([0.035, 0.032, 0.03, alpha], (k * 6 + i) * 4);
    });
    this.age[k] = 0;
    this.strength[k] = alpha;
  }
}
