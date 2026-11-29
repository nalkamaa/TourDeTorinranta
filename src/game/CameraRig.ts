import * as THREE from 'three';

export type CameraMode = 'chase' | 'hood' | 'cinematic';

export interface PhotoFlyInput {
  fwd: number; // -1..+1
  right: number; // -1..+1
  up: number; // -1..+1
  fast: boolean;
}

export interface CameraMotionContext {
  velocity?: THREE.Vector3;
  yawRate?: number;
  longG?: number;
  wallImpact?: number;
}

export class CameraRig {
  mode: CameraMode = 'chase';
  photoMode = false;

  private readonly currentPos = new THREE.Vector3();
  private readonly currentLook = new THREE.Vector3();
  private readonly followDir = new THREE.Vector3(0, 0, -1);
  private smoothSteer = 0;
  private smoothLongG = 0;
  private shakePhase = 0;
  private initialized = false;

  // Scratch vectors to avoid per-frame allocations
  private readonly tmpVelDir = new THREE.Vector3();
  private readonly tmpTargetFollow = new THREE.Vector3();
  private readonly tmpFollowRight = new THREE.Vector3();
  private readonly tmpDesiredPos = new THREE.Vector3();
  private readonly tmpDesiredLook = new THREE.Vector3();

  // Free-cam photo mode spherical/FPS state
  private readonly photoPos = new THREE.Vector3();
  private photoYaw = 0;
  private photoPitch = -0.18;

  /** How much the chase camera follows the direction of travel instead of the nose (higher shows drifts side-on). */
  velocityFollow = 0.48;

  setMode(mode: CameraMode): CameraMode {
    this.mode = mode;
    return this.mode;
  }

  cycleMode(): CameraMode {
    if (this.mode === 'chase') this.mode = 'hood';
    else if (this.mode === 'hood') this.mode = 'cinematic';
    else this.mode = 'chase';
    return this.mode;
  }

  getLabel(): string {
    if (this.photoMode) return 'Photo Free';
    if (this.mode === 'chase') return 'Chase';
    if (this.mode === 'hood') return 'Hood';
    return 'Low Bumper';
  }

  togglePhotoMode(carPos: THREE.Vector3, forward: THREE.Vector3): boolean {
    this.photoMode = !this.photoMode;
    if (this.photoMode) {
      // Start at a heroic 3/4 orbit angle around the Porsche 911
      const right = new THREE.Vector3(-forward.z, 0, forward.x).normalize();
      this.photoPos
        .copy(carPos)
        .addScaledVector(forward, -6.5)
        .addScaledVector(right, 3.8)
        .add(new THREE.Vector3(0, 2.6, 0));
      const lookDir = carPos.clone().add(new THREE.Vector3(0, 0.9, 0)).sub(this.photoPos).normalize();
      this.photoYaw = Math.atan2(-lookDir.x, -lookDir.z);
      this.photoPitch = Math.asin(THREE.MathUtils.clamp(lookDir.y, -0.95, 0.95));
    }
    return this.photoMode;
  }

  focusOnPoint(target: THREE.Vector3): void {
    // Elevated establishing shot 38 m SE of landmark looking WNW toward golden sunset
    this.photoPos.set(target.x + 34, Math.max(18, target.y + 22), target.z + 32);
    const lookDir = target.clone().add(new THREE.Vector3(0, 6, 0)).sub(this.photoPos).normalize();
    this.photoYaw = Math.atan2(-lookDir.x, -lookDir.z);
    this.photoPitch = Math.asin(THREE.MathUtils.clamp(lookDir.y, -0.95, 0.95));
  }

  handleMouseDrag(dx: number, dy: number): void {
    if (!this.photoMode) return;
    this.photoYaw -= dx * 0.0045;
    this.photoPitch = THREE.MathUtils.clamp(this.photoPitch - dy * 0.0045, -1.35, 1.35);
  }

  handleWheel(deltaY: number): void {
    if (!this.photoMode) return;
    const lookDir = this.getPhotoLookDir();
    this.photoPos.addScaledVector(lookDir, -Math.sign(deltaY) * 3.5);
    this.photoPos.y = Math.max(1.1, this.photoPos.y);
  }

  private getPhotoLookDir(): THREE.Vector3 {
    const cp = Math.cos(this.photoPitch);
    return new THREE.Vector3(
      -Math.sin(this.photoYaw) * cp,
      Math.sin(this.photoPitch),
      -Math.cos(this.photoYaw) * cp
    ).normalize();
  }

  updatePhotoMode(dt: number, camera: THREE.PerspectiveCamera, fly: PhotoFlyInput): void {
    const lookDir = this.getPhotoLookDir();
    const rightDir = new THREE.Vector3(-lookDir.z, 0, lookDir.x).normalize();
    const speed = (fly.fast ? 58 : 24) * dt;

    this.photoPos.addScaledVector(lookDir, fly.fwd * speed);
    this.photoPos.addScaledVector(rightDir, fly.right * speed);
    this.photoPos.y = Math.max(1.1, this.photoPos.y + fly.up * speed);

    camera.fov = THREE.MathUtils.lerp(camera.fov, 54, 1 - Math.exp(-8 * dt));
    camera.updateProjectionMatrix();
    camera.position.copy(this.photoPos);
    camera.lookAt(this.photoPos.clone().add(lookDir));
  }

  reset(carPos: THREE.Vector3, forward: THREE.Vector3): void {
    this.followDir.copy(forward).setY(0).normalize();
    this.currentPos.copy(carPos).addScaledVector(this.followDir, -6.0).add(new THREE.Vector3(0, 2.28, 0));
    this.currentLook.copy(carPos).addScaledVector(this.followDir, 12.0).add(new THREE.Vector3(0, 1.0, 0));
    this.smoothSteer = 0;
    this.smoothLongG = 0;
    this.initialized = true;
  }

  update(
    dt: number,
    camera: THREE.PerspectiveCamera,
    carPos: THREE.Vector3,
    forward: THREE.Vector3,
    right: THREE.Vector3,
    speedMs: number,
    steer: number,
    ctx?: CameraMotionContext
  ): void {
    const speedFrac = THREE.MathUtils.clamp(speedMs / 60, 0, 1);
    const yawRate = ctx?.yawRate ?? 0;
    const longG = THREE.MathUtils.clamp(ctx?.longG ?? 0, -2.8, 1.6);
    const wallImpact = ctx?.wallImpact ?? 0;

    // Heavily filter steer & yaw-rate hint so brief A/D micro-taps NEVER jerk the camera
    const apexHint = THREE.MathUtils.clamp(steer * 0.45 + yawRate * 0.62, -1.1, 1.1);
    this.smoothSteer = THREE.MathUtils.lerp(this.smoothSteer, apexHint, 1 - Math.exp(-5.2 * dt));
    this.smoothLongG = THREE.MathUtils.lerp(this.smoothLongG, longG, 1 - Math.exp(-6.5 * dt));

    // Blend heading with velocity vector during forward motion for silky AAA chase follow
    this.tmpTargetFollow.copy(forward).setY(0);
    if (this.tmpTargetFollow.lengthSq() < 1e-6) this.tmpTargetFollow.set(0, 0, -1);
    this.tmpTargetFollow.normalize();

    if (ctx?.velocity && speedMs > 4.5) {
      const fwdDotVel = ctx.velocity.x * forward.x + ctx.velocity.z * forward.z;
      if (fwdDotVel > 3.5) {
        this.tmpVelDir.set(ctx.velocity.x, 0, ctx.velocity.z).normalize();
        const velBlend = THREE.MathUtils.smoothstep(speedMs, 5, 24) * this.velocityFollow;
        this.tmpTargetFollow.lerp(this.tmpVelDir, velBlend).normalize();
      }
    }

    if (!this.initialized) {
      this.followDir.copy(this.tmpTargetFollow);
    } else {
      const followRate = THREE.MathUtils.lerp(6.8, 9.2, speedFrac);
      this.followDir.lerp(this.tmpTargetFollow, 1 - Math.exp(-followRate * dt)).normalize();
    }
    this.tmpFollowRight.set(-this.followDir.z, 0, this.followDir.x).normalize();

    let targetFov: number;
    let posSharpness = 12;
    let lookSharpness = 16;

    if (this.mode === 'hood') {
      // Rigidly mounted above hood/cowl (zero high-speed lag back into cabin/windshield)
      this.tmpDesiredPos.copy(carPos).addScaledVector(forward, 0.62);
      this.tmpDesiredPos.y += 1.14;
      // Gentle, filtered apex look-ahead (zero ±2.2m snap on taps)
      this.tmpDesiredLook
        .copy(carPos)
        .addScaledVector(forward, 26.0)
        .addScaledVector(right, -this.smoothSteer * 1.45);
      this.tmpDesiredLook.y += 0.96;
      targetFov = 66 + speedFrac * 10 + Math.max(0, this.smoothLongG) * 1.0;
    } else if (this.mode === 'cinematic') {
      // Rigidly mounted centered Low Bumper camera just ahead of front splitter (zero high-speed hood clip)
      this.tmpDesiredPos.copy(carPos).addScaledVector(forward, 2.34);
      this.tmpDesiredPos.y += 0.56;
      this.tmpDesiredLook
        .copy(carPos)
        .addScaledVector(forward, 28.0)
        .addScaledVector(right, -this.smoothSteer * 1.25);
      this.tmpDesiredLook.y += 0.58;
      targetFov = 68 + speedFrac * 10 + Math.max(0, this.smoothLongG) * 1.0;
    } else {
      // AAA Chase Camera: rock-steady on straights, organic velocity-blended sweep in corners
      const gPull = THREE.MathUtils.clamp(this.smoothLongG * 0.22, -0.32, 0.36);
      const backDist = 5.85 + speedFrac * 0.95 + gPull;
      const height = 2.24 + speedFrac * 0.22;

      this.tmpDesiredPos
        .copy(carPos)
        .addScaledVector(this.followDir, -backDist)
        .addScaledVector(this.tmpFollowRight, this.smoothSteer * 0.42);
      this.tmpDesiredPos.y += height;

      this.tmpDesiredLook
        .copy(carPos)
        .addScaledVector(this.followDir, 13.5)
        .addScaledVector(this.tmpFollowRight, -this.smoothSteer * 1.55);
      this.tmpDesiredLook.y += 1.04;

      // Visceral speed FOV + gentle acceleration bloom / braking compression
      targetFov = 60 + speedFrac * 12.5 + THREE.MathUtils.clamp(this.smoothLongG * 0.9, -1.6, 1.5);
      posSharpness = 12.5;
      lookSharpness = 15.5;
    }

    if (!this.initialized || this.mode === 'hood' || this.mode === 'cinematic') {
      // Rigid chassis mount for first-person cameras eliminates v/k follow-lag clipping at 220+ km/h;
      // smoothSteer + sub-frame physics interpolation keep look-ahead & motion silky smooth.
      this.currentPos.copy(this.tmpDesiredPos);
      this.currentLook.copy(this.tmpDesiredLook);
      this.initialized = true;
    } else {
      const aPos = 1 - Math.exp(-posSharpness * dt);
      const aLook = 1 - Math.exp(-lookSharpness * dt);
      this.currentPos.lerp(this.tmpDesiredPos, aPos);
      this.currentLook.lerp(this.tmpDesiredLook, aLook);
    }

    if (this.currentPos.y < carPos.y + 0.55) {
      this.currentPos.y = carPos.y + 0.55;
    }

    // Subtle damped micro-bump on barrier contact (tactile, never disorienting)
    camera.position.copy(this.currentPos);
    if (wallImpact > 0.02) {
      this.shakePhase += dt * 48;
      const amp = wallImpact * 0.065;
      camera.position.x += Math.sin(this.shakePhase * 1.3) * amp;
      camera.position.y += Math.cos(this.shakePhase * 1.9) * amp * 0.6;
    }

    camera.fov = THREE.MathUtils.lerp(camera.fov, targetFov, 1 - Math.exp(-6.5 * dt));
    camera.updateProjectionMatrix();
    camera.lookAt(this.currentLook);
  }
}
