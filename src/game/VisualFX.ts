import * as THREE from 'three';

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
  private readonly maxParticles = 72;
  private poolCursor = 0;
  private emitAccum = 0;

  private readonly positions: Float32Array;
  private readonly sizes: Float32Array;
  private readonly alphas: Float32Array;
  private readonly rots: Float32Array;
  private readonly geo: THREE.BufferGeometry;

  private readonly brakeGlowGroup = new THREE.Group();
  private readonly brakeSprites: THREE.Sprite[] = [];
  private brakeHeat = 0;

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
    const smokeMat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: smokeTex },
        uTint: { value: new THREE.Color('#ecd8c4') },
        uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 1.5) },
      },
      vertexShader: `
        attribute float aSize;
        attribute float aAlpha;
        attribute float aRot;
        varying float vAlpha;
        varying float vRot;
        uniform float uPixelRatio;
        void main() {
          vAlpha = aAlpha;
          vRot = aRot;
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = aSize * uPixelRatio * (340.0 / max(-mvPos.z, 1.0));
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: `
        uniform sampler2D uMap;
        uniform vec3 uTint;
        varying float vAlpha;
        varying float vRot;
        void main() {
          if (vAlpha <= 0.004) discard;
          vec2 uv = gl_PointCoord - 0.5;
          float c = cos(vRot);
          float s = sin(vRot);
          vec2 ruv = vec2(uv.x * c - uv.y * s, uv.x * s + uv.y * c) + 0.5;
          vec4 tex = texture2D(uMap, ruv);
          float a = tex.a * vAlpha;
          if (a <= 0.004) discard;
          gl_FragColor = vec4(uTint * tex.rgb, a);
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

    // Layered offset soft puffs for organic billowing smoke
    const blobs: Array<[number, number, number, number]> = [
      [64, 64, 56, 0.55],
      [48, 56, 38, 0.38],
      [78, 58, 36, 0.34],
      [60, 78, 38, 0.32],
      [68, 46, 32, 0.28],
    ];
    for (const [bx, by, br, ba] of blobs) {
      const g = ctx.createRadialGradient(bx, by, br * 0.1, bx, by, br);
      g.addColorStop(0, `rgba(255, 250, 245, ${ba})`);
      g.addColorStop(0.55, `rgba(225, 218, 212, ${ba * 0.55})`);
      g.addColorStop(1, 'rgba(200, 195, 192, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(bx, by, br, 0, Math.PI * 2);
      ctx.fill();
    }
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
    p.maxAge = 0.65 + Math.random() * 0.55;
    p.pos.copy(origin);
    p.pos.x += (Math.random() - 0.5) * 0.22;
    p.pos.y += 0.08 + Math.random() * 0.10;
    p.pos.z += (Math.random() - 0.5) * 0.22;

    p.vel.set(
      baseVel.x * 0.16 + (Math.random() - 0.5) * 1.4,
      0.75 + Math.random() * 0.85,
      baseVel.z * 0.16 + (Math.random() - 0.5) * 1.4
    );
    p.sizeStart = 0.42 + intensity * 0.28;
    p.sizeEnd = 1.9 + intensity * 1.6;
    p.rot = Math.random() * Math.PI * 2;
    p.rotVel = (Math.random() - 0.5) * 2.2;
    p.baseAlpha = Math.min(0.46, 0.18 + intensity * 0.28);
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
      const emitStrength = Math.max(driftEmit, brakeEmit);

      if (emitStrength > 0.08) {
        const rate = 18 + emitStrength * 38; // puffs per second (across both rear wheels)
        this.emitAccum += dt * rate;
        this.tmpFwd.set(-Math.sin(carYaw), 0, -Math.cos(carYaw));
        this.tmpRight.set(Math.cos(carYaw), 0, -Math.sin(carYaw));

        let sideToggle = 0;
        while (this.emitAccum >= 1.0) {
          this.emitAccum -= 1.0;
          const side = sideToggle % 2 === 0 ? -0.78 : 0.78;
          sideToggle++;
          this.tmpWorld
            .copy(carPos)
            .addScaledVector(this.tmpFwd, -1.28)
            .addScaledVector(this.tmpRight, side);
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

  reset(): void {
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
