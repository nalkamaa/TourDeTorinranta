import * as THREE from 'three';
import { TrackSpline } from './TrackSpline';

export type GhostMode = 'pace' | 'best' | 'off';

export interface GhostSample {
  t: number;
  s: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
}

export class GhostCar {
  readonly root: THREE.Group;
  mode: GhostMode = 'pace';

  private readonly paceSamples: GhostSample[] = [];
  private readonly paceDuration = 60.0;
  private bestSamples: GhostSample[] = [];
  private bestDuration: number | null = null;

  private recording: GhostSample[] = [];
  private recTimer = 0;

  private readonly holoMats: THREE.ShaderMaterial[] = [];

  /** Best laps are kept per direction: a lap driven the other way is a different line. */
  private readonly storedBests = new Map<string, { samples: GhostSample[]; duration: number | null }>();
  private trackKey = 'forward';
  private track: TrackSpline;

  constructor(sourceCarRoot: THREE.Group, track: TrackSpline) {
    this.track = track;
    this.root = sourceCarRoot.clone(true) as THREE.Group;
    this.root.userData.isGhostCar = true;
    this.applyGhostMaterial(this.root);
    this.buildTargetPaceSamples();
  }

  private applyGhostMaterial(obj: THREE.Object3D): void {
    // 1. Strip non-geometry helper attachments cloned from player car (VisualFX sprites, lights, contact shadow)
    const toRemove: THREE.Object3D[] = [];
    obj.traverse((child) => {
      if (
        (child as THREE.Light).isLight ||
        (child as THREE.Sprite).isSprite ||
        child.userData?.isContactShadow ||
        child.name === 'CarContactShadow'
      ) {
        toRemove.push(child);
      }
    });
    for (const item of toRemove) {
      item.parent?.remove(item);
    }

    // 2. Clean 2-pass AAA outer-shell Fresnel holographic ghost (depth prepass eliminates internal mesh clutter!)
    const depthPrepassMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });

    const holoMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.FrontSide,
      uniforms: {
        uCoreColor: { value: new THREE.Color('#d8943a') },
        uRimColor: { value: new THREE.Color('#ffe08c') },
        uOpacity: { value: 1.0 },
      },
      vertexShader: `
        varying vec3 vNormalView;
        varying vec3 vViewDir;
        void main() {
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vNormalView = normalize(normalMatrix * normal);
          vViewDir = normalize(-mvPos.xyz);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: `
        uniform vec3 uCoreColor;
        uniform vec3 uRimColor;
        uniform float uOpacity;
        varying vec3 vNormalView;
        varying vec3 vViewDir;
        void main() {
          float ndotv = clamp(abs(dot(normalize(vNormalView), normalize(vViewDir))), 0.0, 1.0);
          float fresnel = pow(1.0 - ndotv, 2.35);
          vec3 col = mix(uCoreColor, uRimColor, fresnel * 0.85 + 0.10);
          float alpha = (0.12 + fresnel * 0.56) * uOpacity;
          if (alpha <= 0.005) discard;
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
    this.holoMats.push(holoMat);

    // 3. Merge all static car submeshes into ONE single car-local BufferGeometry -> 2 total draw calls (depth + holo)!
    // Ensure root is at identity while baking child world matrices into car-local space
    obj.position.set(0, 0, 0);
    obj.rotation.set(0, 0, 0);
    obj.scale.set(1, 1, 1);
    obj.updateMatrixWorld(true);

    const meshes: THREE.Mesh[] = [];
    let totalVerts = 0;
    obj.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const m = child as THREE.Mesh;
        const pos = m.geometry.getAttribute('position');
        if (!pos) return;
        const idx = m.geometry.getIndex();
        totalVerts += idx ? idx.count : pos.count;
        meshes.push(m);
      }
    });

    if (totalVerts > 0) {
      const mergedPos = new Float32Array(totalVerts * 3);
      const mergedNorm = new Float32Array(totalVerts * 3);
      const vPos = new THREE.Vector3();
      const vNorm = new THREE.Vector3();
      const normMat = new THREE.Matrix3();
      let cursor = 0;

      for (const m of meshes) {
        const geo = m.geometry;
        const posAttr = geo.getAttribute('position');
        let normAttr = geo.getAttribute('normal');
        if (!normAttr) {
          geo.computeVertexNormals();
          normAttr = geo.getAttribute('normal');
        }
        const idx = geo.getIndex();
        const matW = m.matrixWorld;
        normMat.getNormalMatrix(matW);

        const count = idx ? idx.count : posAttr.count;
        for (let i = 0; i < count; i++) {
          const vi = idx ? idx.getX(i) : i;
          vPos.fromBufferAttribute(posAttr, vi).applyMatrix4(matW);
          if (normAttr) {
            vNorm.fromBufferAttribute(normAttr, vi).applyMatrix3(normMat).normalize();
          } else {
            vNorm.set(0, 1, 0);
          }
          const out = cursor * 3;
          mergedPos[out] = vPos.x;
          mergedPos[out + 1] = vPos.y;
          mergedPos[out + 2] = vPos.z;
          mergedNorm[out] = vNorm.x;
          mergedNorm[out + 1] = vNorm.y;
          mergedNorm[out + 2] = vNorm.z;
          cursor++;
        }
      }

      // Replace multi-primitive hierarchy with 2 merged meshes (depth prepass + Fresnel holo shell)
      while (obj.children.length > 0) {
        obj.remove(obj.children[0]);
      }

      const mergedGeo = new THREE.BufferGeometry();
      mergedGeo.setAttribute('position', new THREE.BufferAttribute(mergedPos, 3));
      mergedGeo.setAttribute('normal', new THREE.BufferAttribute(mergedNorm, 3));
      mergedGeo.computeBoundingSphere();

      const depthMesh = new THREE.Mesh(mergedGeo, depthPrepassMat);
      depthMesh.castShadow = false;
      depthMesh.receiveShadow = false;
      depthMesh.renderOrder = 2;

      const holoMesh = new THREE.Mesh(mergedGeo, holoMat);
      holoMesh.castShadow = false;
      holoMesh.receiveShadow = false;
      holoMesh.renderOrder = 3;

      obj.add(depthMesh);
      obj.add(holoMesh);
    }
  }

  private buildTargetPaceSamples(): void {
    const pts = this.track.points;
    const n = pts.length;
    const totalLen = this.track.totalLength;

    const vMax = new Array<number>(n).fill(60.5);
    for (let i = 0; i < n; i++) {
      const c = Math.max(Math.abs(this.track.curvatures[i]), 0.001);
      vMax[i] = Math.min(60.5, Math.max(16.0, Math.sqrt((1.35 * 9.81) / c)));
    }

    const vSim = [...vMax];
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < n; i++) {
        const next = (i + 1) % n;
        const ds = this.segmentLength(i, next, totalLen);
        vSim[next] = Math.min(vSim[next], Math.sqrt(vSim[i] * vSim[i] + 2 * 11.5 * ds));
      }
      for (let i = n - 1; i >= 0; i--) {
        const next = (i + 1) % n;
        const ds = this.segmentLength(i, next, totalLen);
        vSim[i] = Math.min(vSim[i], Math.sqrt(vSim[next] * vSim[next] + 2 * 21.0 * ds));
      }
    }

    const rawTimes: number[] = [0];
    let accT = 0;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const ds = this.segmentLength(i, next, totalLen);
      accT += ds / Math.max(10, (vSim[i] + vSim[next]) * 0.5);
      rawTimes.push(accT);
    }

    // Scale cleanly to exact 60.00s target lap
    const scale = this.paceDuration / Math.max(1, accT);
    this.paceSamples.length = 0;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const tang = this.track.tangents[i];
      this.paceSamples.push({
        t: rawTimes[i] * scale,
        s: this.track.distances[i],
        x: p.x,
        y: p.y,
        z: p.z,
        yaw: Math.atan2(-tang.x, -tang.z),
      });
    }
    const p0 = pts[0];
    const t0 = this.track.tangents[0];
    this.paceSamples.push({
      t: this.paceDuration,
      s: totalLen,
      x: p0.x,
      y: p0.y,
      z: p0.z,
      yaw: Math.atan2(-t0.x, -t0.z),
    });
  }

  private segmentLength(i: number, next: number, totalLen: number): number {
    const s0 = this.track.distances[i];
    const s1 = this.track.distances[next];
    return s1 >= s0 ? s1 - s0 : totalLen - s0 + s1;
  }

  /** Switch the ghost to another direction of the circuit: pace line rebuilt, its own best lap restored. */
  setTrack(track: TrackSpline, key: string): void {
    if (track === this.track && key === this.trackKey) return;
    this.storedBests.set(this.trackKey, { samples: this.bestSamples, duration: this.bestDuration });
    const stored = this.storedBests.get(key);
    this.bestSamples = stored?.samples ?? [];
    this.bestDuration = stored?.duration ?? null;
    this.trackKey = key;
    this.track = track;
    this.recording = [];
    this.buildTargetPaceSamples();
    if (this.mode === 'best' && this.bestSamples.length <= 10) this.mode = 'pace';
  }

  cycleMode(): GhostMode {
    if (this.mode === 'pace') {
      this.mode = this.bestSamples.length > 10 ? 'best' : 'off';
    } else if (this.mode === 'best') {
      this.mode = 'off';
    } else {
      this.mode = 'pace';
    }
    this.root.visible = this.mode !== 'off';
    return this.mode;
  }

  getLabel(): string {
    if (this.mode === 'pace') return '1:00 Pace';
    if (this.mode === 'best') return 'Best Lap';
    return 'Off';
  }

  startRecording(): void {
    this.recording = [];
    this.recTimer = 0;
  }

  recordSample(dt: number, lapTime: number, s: number, pos: THREE.Vector3, yaw: number): void {
    this.recTimer += dt;
    if (this.recTimer >= 0.08 || this.recording.length === 0) {
      this.recTimer = 0;
      this.recording.push({ t: lapTime, s, x: pos.x, y: pos.y, z: pos.z, yaw });
    }
  }

  finishLap(lapTime: number): void {
    if (this.recording.length > 20 && (this.bestDuration === null || lapTime < this.bestDuration)) {
      this.bestDuration = lapTime;
      this.bestSamples = [...this.recording];
      if (this.mode === 'pace') {
        this.mode = 'best';
      }
    }
    this.startRecording();
  }

  update(lapTime: number, playerS: number, visible: boolean): { deltaSec: number | null; targetTime: number } {
    const samples = this.mode === 'best' && this.bestSamples.length > 10 ? this.bestSamples : this.paceSamples;
    const duration = this.mode === 'best' && this.bestDuration !== null ? this.bestDuration : this.paceDuration;

    if (!visible || this.mode === 'off' || samples.length < 2) {
      this.root.visible = false;
      return { deltaSec: null, targetTime: duration };
    }

    const tMod = ((lapTime % duration) + duration) % duration;
    const pose = this.sampleByTime(samples, tMod);
    this.root.position.set(pose.x, pose.y, pose.z);
    this.root.rotation.set(0, pose.yaw, 0);

    // Smooth proximity fade so ghost never overlaps/obscures the player's car at the start grid or when overtaking
    const totalLen = Math.max(1, this.track.totalLength);
    const rawDs = Math.abs(pose.s - playerS);
    const trackSep = Math.min(rawDs, totalLen - rawDs);
    const proxFade = THREE.MathUtils.smoothstep(trackSep, 3.8, 10.5);
    for (const mat of this.holoMats) {
      mat.uniforms.uOpacity.value = proxFade;
    }
    this.root.visible = proxFade > 0.02;

    // Compute live split delta vs ghost's time at player's current track distance s
    const ghostTAtPlayer = this.estimateTimeAtDistance(samples, playerS);
    const deltaSec = ghostTAtPlayer !== null ? lapTime - ghostTAtPlayer : null;
    return { deltaSec, targetTime: duration };
  }

  private sampleByTime(samples: GhostSample[], t: number): GhostSample {
    let lo = 0;
    let hi = samples.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].t <= t) lo = mid;
      else hi = mid;
    }
    const a = samples[lo];
    const b = samples[hi];
    const span = Math.max(1e-4, b.t - a.t);
    const f = THREE.MathUtils.clamp((t - a.t) / span, 0, 1);
    const dyaw = Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw));
    return {
      t,
      s: THREE.MathUtils.lerp(a.s, b.s, f),
      x: THREE.MathUtils.lerp(a.x, b.x, f),
      y: THREE.MathUtils.lerp(a.y, b.y, f),
      z: THREE.MathUtils.lerp(a.z, b.z, f),
      yaw: a.yaw + dyaw * f,
    };
  }

  private estimateTimeAtDistance(samples: GhostSample[], s: number): number | null {
    for (let i = 0; i < samples.length - 1; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      if (s >= a.s && s <= b.s) {
        const f = (s - a.s) / Math.max(1e-4, b.s - a.s);
        return THREE.MathUtils.lerp(a.t, b.t, f);
      }
    }
    return null;
  }
}
