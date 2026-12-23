import * as THREE from 'three';
import { SkidMarks } from './DriftArenaScene';

interface SmokeParticle {
  alive: boolean;
  age: number;
  maxAge: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  sizeStart: number;
  sizeEnd: number;
  rot: number;
  rotVel: number;
  baseAlpha: number;
}

/**
 * Lightweight pooled driving FX:
 *  - GPU Points tire-smoke puffs (single draw call, zero per-frame allocations)
 *  - 4 additive warm brake-disc glow sprites nestled inside the GT3 wheel hubs
 */
export class VisualFX {
  readonly smokePoints: THREE.Points;
  private readonly pool: SmokeParticle[] = [];
  private readonly maxParticles = 220;
  private poolCursor = 0;
  private emitAccum = 0;
  private readonly smokeUniforms: { uMap: { value: THREE.Texture }; uTint: { value: THREE.Color }; uSunTint: { value: THREE.Color }; uSunView: { value: THREE.Vector3 }; uScale: { value: number }; uGroundY: { value: number } };
  private readonly skids: SkidMarks;
  private winter = false;
  leaveSkids = true;

  private readonly positions: Float32Array;
  private readonly sizes: Float32Array;
  private readonly alphas: Float32Array;
  private readonly rots: Float32Array;
  private readonly geo: THREE.BufferGeometry;

  private readonly brakeGlowGroup = new THREE.Group();
  private readonly brakeSprites: THREE.Sprite[] = [];
  private brakeHeat = 0;
  private leftWheelNext = true;

  // Scratch vectors to avoid GC pressure
  private readonly tmpWorld = new THREE.Vector3();
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();

  constructor(scene: THREE.Scene, carRoot: THREE.Group) {
    this.positions = new Float32Array(this.maxParticles * 3);
    this.sizes = new Float32Array(this.maxParticles);
    this.alphas = new Float32Array(this.maxParticles);
    this.rots = new Float32Array(this.maxParticles);

    for (let i = 0; i < this.maxParticles; i++) {
      this.pool.push({
        alive: false,
        age: 0,
        maxAge: 1,
        pos: new THREE.Vector3(0, -100, 0),
        vel: new THREE.Vector3(),
        sizeStart: 0.4,
        sizeEnd: 2.2,
        rot: 0,
        rotVel: 0,
        baseAlpha: 0.35,
      });
      this.positions[i * 3 + 1] = -100;
      this.sizes[i] = 0;
      this.alphas[i] = 0;
    }

    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    this.geo.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1));
    this.geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alphas, 1));
    this.geo.setAttribute('aRot', new THREE.BufferAttribute(this.rots, 1));

    const smokeTex = this.createSmokeTexture();
    this.smokeUniforms = {
      uMap: { value: smokeTex },
      uTint: { value: new THREE.Color(0.34, 0.33, 0.35) },
      uSunTint: { value: new THREE.Color(0.75, 0.48, 0.28) },
      uSunView: { value: new THREE.Vector3(0, 1, 0) },
      uScale: { value: 700 },
      uGroundY: { value: 0 },
    };
    this.skids = new SkidMarks();
    scene.add(this.skids.mesh);
    const smokeMat = new THREE.ShaderMaterial({
      uniforms: this.smokeUniforms,
      vertexShader: `
        attribute float aSize;
        attribute float aAlpha;
        attribute float aRot;
        varying float vAlpha;
        varying float vRot;
        varying vec2 vHeight;
        uniform float uScale;
        uniform float uGroundY;
        void main() {
          vRot = aRot;
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = min(900.0, aSize * uScale / max(-mvPos.z, 0.6));
          // Height of the puff's centre over the road, and how much of it one sprite-height covers.
          vHeight = vec2((modelMatrix * vec4(position, 1.0)).y - uGroundY, gl_PointSize * max(-mvPos.z, 0.6) / uScale * viewMatrix[1][1]);
          // Puffs thin out right in front of the lens.
          vAlpha = aAlpha * smoothstep(0.8, 3.0, -mvPos.z);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: `
        uniform sampler2D uMap;
        uniform vec3 uTint;
        uniform vec3 uSunTint;
        uniform vec3 uSunView;
        varying float vAlpha;
        varying float vRot;
        varying vec2 vHeight;
        void main() {
          if (vAlpha <= 0.004) discard;
          vec2 uv = gl_PointCoord - 0.5;
          float c = cos(vRot);
          float s = sin(vRot);
          vec2 ruv = vec2(uv.x * c - uv.y * s, uv.x * s + uv.y * c) + 0.5;
          vec4 tex = texture2D(uMap, ruv);
          // Melt into the road instead of being sliced by it.
          float height = vHeight.x - uv.y * vHeight.y;
          float a = tex.a * vAlpha * smoothstep(0.0, 0.6, height);
          if (a <= 0.004) discard;
          // The puff is shaded like a soft ball lit by the low sun.
          vec2 q = vec2(uv.x, -uv.y) * 2.0;
          vec3 n = vec3(q, sqrt(max(0.0, 1.0 - dot(q, q))));
          float lit = clamp(dot(n, uSunView) * 0.6 + 0.4, 0.0, 1.0);
          gl_FragColor = vec4((uTint + uSunTint * lit) * mix(0.8, 1.1, tex.r), a);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.smokePoints = new THREE.Points(this.geo, smokeMat);
    this.smokePoints.frustumCulled = false;
    this.smokePoints.renderOrder = 3;
    scene.add(this.smokePoints);

    // 4 Brake-disc glow sprites attached to carRoot at exact GT3 rotor coordinates
    // Three.js coords from Blender (export_yup=True): rotor outer face X = +-0.763, Y = 0.34, Z = +-1.23 (r = 0.21m)
    const brakeTex = this.createBrakeGlowTexture();
    const hubPositions: Array<[number, number, number]> = [
      [-0.763, 0.34, -1.23], // FL
      [0.763, 0.34, -1.23],  // FR
      [-0.763, 0.34, 1.23],  // RL
      [0.763, 0.34, 1.23],   // RR
    ];

    for (const [hx, hy, hz] of hubPositions) {
      const mat = new THREE.SpriteMaterial({
        map: brakeTex,
        color: new THREE.Color('#ff6a18'),
        blending: THREE.AdditiveBlending,
        transparent: true,
        depthWrite: false,
        opacity: 0,
      });
      const sp = new THREE.Sprite(mat);
      sp.position.set(hx, hy, hz);
      sp.scale.set(0.38, 0.38, 1);
      sp.visible = false;
      sp.renderOrder = 4;
      this.brakeGlowGroup.add(sp);
      this.brakeSprites.push(sp);
    }
    carRoot.add(this.brakeGlowGroup);
  }

  private createSmokeTexture(): THREE.CanvasTexture {
    const size = 128;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, size, size);

    // Billowing puff: fractal noise eating into a soft disc.
    const img = ctx.createImageData(size, size);
    const grid = new Float32Array(33 * 33);
    for (let i = 0; i < grid.length; i++) grid[i] = Math.random();
    const noise = (x: number, y: number) => {
      const xi = Math.floor(x);
      const yi = Math.floor(y);
      const fx = x - xi;
      const fy = y - yi;
      const u = fx * fx * (3 - 2 * fx);
      const v = fy * fy * (3 - 2 * fy);
      const g = (a: number, b: number) => grid[(b & 31) * 33 + (a & 31)];
      return (g(xi, yi) * (1 - u) + g(xi + 1, yi) * u) * (1 - v) + (g(xi, yi + 1) * (1 - u) + g(xi + 1, yi + 1) * u) * v;
    };
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const v = y / size;
        const n = noise(u * 4, v * 4) * 0.5 + noise(u * 9 + 7, v * 9 + 3) * 0.3 + noise(u * 19 + 1, v * 19 + 11) * 0.2;
        const r = Math.hypot(u - 0.5, v - 0.5) * 2;
        const disc = Math.max(0, 1 - r * r);
        const a = THREE.MathUtils.smoothstep(disc * (0.45 + n), 0.12, 0.95) * Math.min(1, disc * 2.5);
        const k = (y * size + x) * 4;
        img.data[k] = img.data[k + 1] = img.data[k + 2] = 120 + n * 135;
        img.data[k + 3] = a * 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createBrakeGlowTexture(): THREE.CanvasTexture {
    const size = 64;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    const cx = size * 0.5;
    // Hot glowing annular brake rotor ring
    const g = ctx.createRadialGradient(cx, cx, size * 0.10, cx, cx, size * 0.48);
    g.addColorStop(0.0, 'rgba(180, 40, 5, 0.15)');
    g.addColorStop(0.32, 'rgba(255, 150, 40, 0.95)');
    g.addColorStop(0.58, 'rgba(255, 78, 12, 0.72)');
    g.addColorStop(0.82, 'rgba(220, 32, 4, 0.20)');
    g.addColorStop(1.0, 'rgba(180, 18, 0, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private spawnPuff(origin: THREE.Vector3, baseVel: THREE.Vector3, intensity: number): void {
    const p = this.pool[this.poolCursor];
    this.poolCursor = (this.poolCursor + 1) % this.maxParticles;

    p.alive = true;
    p.age = 0;
    p.maxAge = 0.9 + intensity * 0.9 + Math.random() * 0.6;
    p.pos.copy(origin);
    p.pos.x += (Math.random() - 0.5) * 0.22;
    p.pos.y += 0.08 + Math.random() * 0.10;
    p.pos.z += (Math.random() - 0.5) * 0.22;

    p.vel.set(
      baseVel.x * 0.16 + (Math.random() - 0.5) * 1.4,
      0.35 + Math.random() * 0.55,
      baseVel.z * 0.16 + (Math.random() - 0.5) * 1.4
    );
    p.sizeStart = 0.5 + intensity * 0.3;
    p.sizeEnd = 2.4 + intensity * 2.6;
    p.rot = Math.random() * Math.PI * 2;
    p.rotVel = (Math.random() - 0.5) * 1.3;
    p.baseAlpha = Math.min(0.5, 0.12 + intensity * 0.4);
  }

  update(
    dt: number,
    carPos: THREE.Vector3,
    carYaw: number,
    carVel: THREE.Vector3,
    speedMs: number,
    tireSlip: number,
    braking: boolean,
    active: boolean
  ): void {
    this.tmpFwd.set(-Math.sin(carYaw), 0, -Math.cos(carYaw));
    this.tmpRight.set(Math.cos(carYaw), 0, -Math.sin(carYaw));
    this.smokeUniforms.uGroundY.value = carPos.y;
    this.skids.update(dt, carPos, this.tmpFwd, this.tmpRight, active && this.leaveSkids && !this.winter ? tireSlip : 0, carPos.y + 0.016);

    // 1. Brake-disc thermal glow
    const hardBrake = active && braking && speedMs > 9.0;
    const heatRate = hardBrake ? Math.min(1.0, (speedMs - 6.0) / 28.0) * 2.4 : -0.85;
    this.brakeHeat = THREE.MathUtils.clamp(this.brakeHeat + heatRate * dt, 0, 1);

    const showBrake = this.brakeHeat > 0.03;
    for (let i = 0; i < this.brakeSprites.length; i++) {
      const sp = this.brakeSprites[i];
      sp.visible = showBrake;
      if (showBrake) {
        // Front discs run slightly hotter than rear discs under braking; keep halo tightly inside 0.42m rotor rim
        const bias = i < 2 ? 1.0 : 0.72;
        const h = this.brakeHeat * bias;
        const mat = sp.material as THREE.SpriteMaterial;
        mat.opacity = Math.min(0.76, h * 0.76);
        mat.color.setRGB(1.0, THREE.MathUtils.lerp(0.24, 0.54, h), THREE.MathUtils.lerp(0.04, 0.16, h));
        const sc = 0.30 + h * 0.11;
        sp.scale.set(sc, sc, 1);
      }
    }

    // 2. Emit tire smoke on drift or heavy braking
    if (active) {
      const driftEmit = tireSlip > 0.26 ? (tireSlip - 0.22) * 1.3 : 0;
      const brakeEmit = braking && speedMs > 18 ? Math.min(0.65, (speedMs - 16) / 36) : 0;
      // On snow the tyres throw up powder instead of smoke, at any speed.
      const powder = this.winter && speedMs > 6 ? Math.min(0.75, speedMs / 60 + driftEmit) : 0;
      const emitStrength = Math.max(driftEmit, this.winter ? 0 : brakeEmit * 0.6, powder);

      if (emitStrength > 0.08) {
        const rate = 26 + emitStrength * 60; // puffs per second (across both rear wheels)
        this.emitAccum += dt * rate;

        while (this.emitAccum >= 1.0) {
          this.emitAccum -= 1.0;
          const side = this.leftWheelNext ? -0.78 : 0.78;
          this.leftWheelNext = !this.leftWheelNext;
          this.tmpWorld
            .copy(carPos)
            .addScaledVector(this.tmpFwd, -1.28)
            .addScaledVector(this.tmpRight, side)
            // Spread along the way driven since the last frame, so the plume has no gaps.
            .addScaledVector(carVel, -dt * Math.random());
          this.spawnPuff(this.tmpWorld, carVel, Math.min(1.0, emitStrength));
        }
      } else {
        this.emitAccum = 0;
      }
    }

    // 3. Integrate active smoke pool
    let anyDirty = false;
    for (let i = 0; i < this.maxParticles; i++) {
      const p = this.pool[i];
      if (!p.alive) continue;
      anyDirty = true;
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.alive = false;
        this.alphas[i] = 0;
        this.sizes[i] = 0;
        this.positions[i * 3 + 1] = -100;
        continue;
      }

      const f = p.age / p.maxAge;
      const drag = Math.exp(-2.4 * dt);
      p.vel.x *= drag;
      p.vel.z *= drag;
      p.vel.y = THREE.MathUtils.lerp(p.vel.y, 0.35, 1 - Math.exp(-2.0 * dt));
      p.pos.addScaledVector(p.vel, dt);
      p.rot += p.rotVel * dt;

      // Quick fade-in, smooth fade-out
      const fadeIn = Math.min(1.0, f / 0.14);
      const fadeOut = Math.pow(1.0 - f, 1.55);

      this.positions[i * 3] = p.pos.x;
      this.positions[i * 3 + 1] = p.pos.y;
      this.positions[i * 3 + 2] = p.pos.z;
      this.sizes[i] = THREE.MathUtils.lerp(p.sizeStart, p.sizeEnd, Math.sqrt(f));
      this.alphas[i] = p.baseAlpha * fadeIn * fadeOut;
      this.rots[i] = p.rot;
    }

    if (anyDirty) {
      (this.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (this.geo.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
      (this.geo.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
      (this.geo.attributes.aRot as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  /** Light on the smoke, and the size of a metre on screen at one metre's distance. */
  setView(camera: THREE.PerspectiveCamera, renderHeightPx: number, sunDir: THREE.Vector3, night: boolean, winter: boolean): void {
    this.winter = winter;
    const u = this.smokeUniforms;
    u.uScale.value = renderHeightPx / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5));
    u.uSunView.value.copy(sunDir).transformDirection(camera.matrixWorldInverse);
    if (night) {
      u.uTint.value.setRGB(0.045, 0.045, 0.06);
      u.uSunTint.value.setRGB(0.05, 0.045, 0.045);
    } else if (winter) {
      u.uTint.value.setRGB(0.5, 0.52, 0.6);
      u.uSunTint.value.setRGB(0.6, 0.48, 0.38);
    } else {
      u.uTint.value.setRGB(0.27, 0.265, 0.29);
      u.uSunTint.value.setRGB(0.55, 0.37, 0.24);
    }
  }

  reset(): void {
    this.skids.clear();
    this.brakeHeat = 0;
    this.emitAccum = 0;
    for (const sp of this.brakeSprites) sp.visible = false;
    for (let i = 0; i < this.maxParticles; i++) {
      this.pool[i].alive = false;
      this.alphas[i] = 0;
      this.sizes[i] = 0;
      this.positions[i * 3 + 1] = -100;
    }
    (this.geo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.geo.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (this.geo.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
  }
}
