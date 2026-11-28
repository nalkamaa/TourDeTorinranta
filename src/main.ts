import * as THREE from 'three';
import './style.css';
import { CameraMode, CameraRig } from './game/CameraRig';
import { EngineAudio } from './game/EngineAudio';
import { GhostCar } from './game/GhostCar';
import { CarRig, GoldenHourScene, PORSCHE_PAINTS } from './game/GoldenHourScene';
import { HUD } from './game/HUD';
import { ControllerStatus, ControllerType, InputController } from './game/InputController';
import { CarInput, HandlingMode, PorschePhysics } from './game/PorschePhysics';
import { LandmarkMeta, LapTracker, TrackSpline, UpcomingCorner } from './game/TrackSpline';
import { VisualFX } from './game/VisualFX';

interface OuluDebugStats {
  fps: number;
  draws: number;
  triangles: number;
  speedKmh: number;
  gear: number;
  pos: [number, number, number];
  landmark: string | null;
  sunDeg: number;
  photoMode: boolean;
  racePhase: string;
  landmarks: Array<{ name: string; pos: [number, number, number]; trackIdx?: number }>;
}

interface OuluPhysicsTelemetry {
  speedKmh: number;
  speedMs: number;
  gear: number;
  rpm: number;
  lateralOffset: number;
  trackHalfWidth: number;
  maxLat: number;
  slipAngleDeg: number;
  yawRateDeg: number;
  lateralG: number;
  longG: number;
  steerInput: number;
  steerAngleDeg: number;
  tireSlip: number;
  braking: boolean;
  escActive: boolean;
  handlingMode: HandlingMode;
  wallContact: boolean;
  wallHits: number;
  wallImpact: number;
  trackIdx: number;
  s: number;
  totalLength: number;
  lap: number;
  lapTime: number;
  bestLap: number | null;
  lastLap: number | null;
  pos: [number, number, number];
  yawDeg: number;
  upcomingCorner: UpcomingCorner;
}

interface OuluDebugAPI {
  teleport: (nameOrIdx: string | number) => { landmark: string | null; trackIdx: number; pos: [number, number, number] };
  setPhotoCam: (posArr: [number, number, number], lookAtArr: [number, number, number]) => void;
  setSun: (deg: number) => number;
  setHudHidden: (hidden: boolean) => boolean;
  setPaint: (hexOrIdx: string | number) => void;
  getStats: () => OuluDebugStats;
  // Deterministic driving QA helpers
  startRaceImmediate: () => void;
  setControlInput: (input: Partial<CarInput> | null) => void;
  setControllerType: (type: ControllerType) => ControllerStatus;
  getControllerStatus: () => ControllerStatus;
  setHandlingMode: (mode: HandlingMode) => HandlingMode;
  setCameraMode: (mode: CameraMode) => string;
  setSpeed: (speedKmh: number) => void;
  setCarPose: (trackIdx: number, lateralOffset?: number, yawOffsetDeg?: number, speedKmh?: number) => void;
  resetTelemetryCounters: () => void;
  getPhysicsTelemetry: () => OuluPhysicsTelemetry;
}

declare global {
  interface Window {
    __OULU_DEBUG__?: OuluDebugAPI;
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const HANDLING_STORAGE_KEY = 'oulu_handling_mode';

function loadSavedHandlingMode(): HandlingMode {
  try {
    const val = localStorage.getItem(HANDLING_STORAGE_KEY);
    if (val === 'easy' || val === 'sport' || val === 'track') {
      return val as HandlingMode;
    }
  } catch {
    // Ignore sandbox errors
  }
  return 'easy';
}

function saveHandlingMode(mode: HandlingMode): void {
  try {
    localStorage.setItem(HANDLING_STORAGE_KEY, mode);
  } catch {
    // Ignore sandbox errors
  }
}

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const hudRoot = document.getElementById('hud-root') as HTMLElement;

  const sceneManager = new GoldenHourScene(canvas);
  const audio = new EngineAudio();
  const cameraRig = new CameraRig();
  const lapTracker = new LapTracker();

  let track: TrackSpline;
  let physics: PorschePhysics;
  let carRig: CarRig;
  let ghost: GhostCar;
  let visualFX: VisualFX;

  let racePhase: 'menu' | 'countdown' | 'racing' | 'finished' = 'menu';
  let countdownTimer = 0;

  // Deterministic PhotoCam lock & injected driving controls set via window.__OULU_DEBUG__
  let debugPhotoCam: { pos: THREE.Vector3; lookAt: THREE.Vector3 } | null = null;
  let debugControlInput: CarInput | null = null;

  const keys = new Set<string>();
  let draggingCam = false;
  let lastPointerX = 0;
  let lastPointerY = 0;

  const inputController = new InputController({
    onStartOrRestart: () => {
      if (!physics) return;
      hud.hideModal();
      startRace();
    },
    onCycleCamera: () => {
      debugPhotoCam = null;
      cameraRig.cycleMode();
      hud.setCameraLabel(cameraRig.getLabel());
    },
    onToggleHandling: () => {
      if (!physics) return;
      physics.toggleHandlingMode();
      saveHandlingMode(physics.handlingMode);
      hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
    },
    onCycleGhost: () => {
      if (!ghost) return;
      ghost.cycleMode();
      hud.setGhostLabel(ghost.getLabel());
    },
    onResetCar: () => {
      if (!physics) return;
      physics.resetToNearestTrack();
      visualFX?.reset();
    },
  });

  const hud = new HUD(hudRoot, {
    onStartRace: () => startRace(),
    onRestartRace: () => startRace(),
    onSelectController: (type) => {
      inputController.setControllerType(type);
      return inputController.getStatus();
    },
    onToggleController: () => {
      inputController.toggleControllerType();
      return inputController.getStatus();
    },
    onCycleCamera: () => {
      debugPhotoCam = null;
      if (cameraRig.photoMode) {
        cameraRig.photoMode = false;
        hud.setPhotoMode(false);
      }
      cameraRig.cycleMode();
      return cameraRig.getLabel();
    },
    onTogglePhotoMode: () => togglePhotoMode(),
    onCycleGhost: () => {
      ghost.cycleMode();
      return ghost.getLabel();
    },
    onToggleHandling: () => {
      if (!physics) return 'Easy (Kids)';
      physics.toggleHandlingMode();
      saveHandlingMode(physics.handlingMode);
      hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
      return physics.getHandlingLabel();
    },
    onSelectHandling: (mode) => {
      if (!physics) {
        saveHandlingMode(mode);
        return mode === 'easy' ? 'Easy (Kids)' : mode === 'track' ? 'GT3 Track' : 'GT3 Sport';
      }
      physics.setHandlingMode(mode);
      saveHandlingMode(physics.handlingMode);
      hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
      return physics.getHandlingLabel();
    },
    onResetCar: () => {
      if (physics) physics.resetToNearestTrack();
      visualFX?.reset();
    },
    onToggleAudio: () => audio.toggleMute(),
    onSelectPaint: (hex) => sceneManager.setPaintColor(hex),
    onSunElevation: (deg) => sceneManager.setSunElevationDeg(deg),
    onTeleportLandmark: (lm: LandmarkMeta) => handleTeleportLandmark(lm),
  });

  function syncCarRigFromPhysics(): void {
    carRig.root.position.copy(physics.position);
    carRig.root.rotation.set(0, physics.yaw, 0);
    carRig.bodyGroup.rotation.set(physics.pitch, 0, physics.roll);

    if (carRig.wheels.fl) {
      carRig.wheels.fl.rotation.y = physics.steerAngle;
      carRig.wheels.fl.rotation.x = physics.wheelSpin;
    }
    if (carRig.wheels.fr) {
      carRig.wheels.fr.rotation.y = physics.steerAngle;
      carRig.wheels.fr.rotation.x = physics.wheelSpin;
    }
    if (carRig.wheels.rl) {
      carRig.wheels.rl.rotation.x = physics.wheelSpin;
    }
    if (carRig.wheels.rr) {
      carRig.wheels.rr.rotation.x = physics.wheelSpin;
    }
  }

  function startRace(immediate = false): void {
    audio.init();
    debugPhotoCam = null;
    if (cameraRig.photoMode) {
      cameraRig.photoMode = false;
      hud.setPhotoMode(false);
    }
    physics.resetToStart();
    visualFX?.reset();
    const initial = physics.step(0, { throttle: 0, brake: 0, steer: 0, handbrake: false }, false);
    lapTracker.reset(initial.trackSample.s);
    ghost.startRecording();
    cameraRig.reset(physics.position, physics.getForwardVector());
    hud.setCameraLabel(cameraRig.getLabel());
    hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
    if (immediate) {
      racePhase = 'racing';
      countdownTimer = 0;
    } else {
      racePhase = 'countdown';
      countdownTimer = 2.6;
    }
  }

  function togglePhotoMode(): boolean {
    if (!physics) return false;
    debugPhotoCam = null;
    const active = cameraRig.togglePhotoMode(physics.position, physics.getForwardVector());
    hud.setPhotoMode(active);
    hud.setCameraLabel(cameraRig.getLabel());
    return active;
  }

  function handleTeleportLandmark(lm: LandmarkMeta): void {
    if (!physics) return;
    debugPhotoCam = null;
    hud.showLandmark(lm);
    if (cameraRig.photoMode) {
      cameraRig.focusOnPoint(new THREE.Vector3(...lm.pos));
    } else {
      audio.init();
      const idx = lm.trackIdx ?? 0;
      const sample = physics.teleportToTrackIndex(idx);
      visualFX?.reset();
      lapTracker.reset(sample.s);
      ghost.startRecording();
      cameraRig.reset(physics.position, physics.getForwardVector());
      racePhase = 'racing';
    }
  }

  function gatherDrivingInput(): CarInput {
    const polled = inputController.poll(keys, {
      racePhase,
      inPhotoMode: cameraRig.photoMode,
    });
    if (debugControlInput) {
      return debugControlInput;
    }
    return polled;
  }

  // Photo mode mouse-drag look & wheel dolly
  canvas.addEventListener('pointerdown', (e) => {
    if (!cameraRig.photoMode) return;
    debugPhotoCam = null;
    draggingCam = true;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
  });
  window.addEventListener('pointermove', (e) => {
    if (!draggingCam || !cameraRig.photoMode) return;
    cameraRig.handleMouseDrag(e.clientX - lastPointerX, e.clientY - lastPointerY);
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
  });
  window.addEventListener('pointerup', () => {
    draggingCam = false;
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (cameraRig.photoMode) {
        debugPhotoCam = null;
        e.preventDefault();
        cameraRig.handleWheel(e.deltaY);
      }
    },
    { passive: false }
  );

  // Prevent stuck keys if window loses focus or tab switches
  window.addEventListener('blur', () => {
    keys.clear();
    draggingCam = false;
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      keys.clear();
      draggingCam = false;
    }
  });

  window.addEventListener('resize', () => sceneManager.resize());
  window.addEventListener('keydown', (e) => {
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) {
      e.preventDefault();
    }
    keys.add(e.code);

    if (
      cameraRig.photoMode &&
      ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(
        e.code
      )
    ) {
      debugPhotoCam = null;
    }

    if (e.code === 'KeyC' && !cameraRig.photoMode) {
      cameraRig.cycleMode();
      hud.setCameraLabel(cameraRig.getLabel());
    } else if (e.code === 'KeyV' && physics && !cameraRig.photoMode) {
      physics.toggleHandlingMode();
      saveHandlingMode(physics.handlingMode);
      hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
    } else if (e.code === 'KeyP' && physics) {
      togglePhotoMode();
    } else if (e.code === 'KeyG' && ghost) {
      ghost.cycleMode();
      hud.setGhostLabel(ghost.getLabel());
    } else if (e.code === 'KeyH') {
      hud.toggleHudHidden();
    } else if (e.code === 'KeyR' && physics && racePhase === 'racing' && !cameraRig.photoMode) {
      physics.resetToNearestTrack();
      visualFX?.reset();
    } else if (e.code === 'KeyM') {
      hud.setAudioMuted(audio.toggleMute());
    } else if (e.code === 'Enter' && physics && (racePhase === 'menu' || racePhase === 'finished')) {
      hud.hideModal();
      startRace();
    }
  });
  window.addEventListener('keyup', (e) => keys.delete(e.code));

  // Load Blender assets + track metadata
  track = await TrackSpline.load('./track_meta.json');
  physics = new PorschePhysics(track);
  const savedMode = loadSavedHandlingMode();
  physics.setHandlingMode(savedMode);
  carRig = await sceneManager.loadWorldAndCar(track.meta);
  visualFX = new VisualFX(sceneManager.scene, carRig.root);
  ghost = new GhostCar(carRig.root, track);
  sceneManager.scene.add(ghost.root);

  hud.initMinimap(track.meta);
  hud.setGhostLabel(ghost.getLabel());
  hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
  hud.setControllerStatus(inputController.getStatus());
  syncCarRigFromPhysics();
  cameraRig.reset(physics.position, physics.getForwardVector());
  hud.setReady();

  let fpsAvg = 60;
  let lastSpeedKmh = 0;
  let lastTime = performance.now();

  const forwardVec = new THREE.Vector3();
  const rightVec = new THREE.Vector3();

  // Helper to resolve nearest landmark for telemetry/debug hook
  function getNearestLandmarkName(pos: THREE.Vector3): string | null {
    let bestName: string | null = null;
    let bestD2 = Infinity;
    for (const lm of track.meta.landmarks) {
      const dx = pos.x - lm.pos[0];
      const dz = pos.z - lm.pos[2];
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestName = lm.name;
      }
    }
    return bestName;
  }

  // Deterministic Verification Hook (window.__OULU_DEBUG__)
  const landmarkAliases: Record<string, string[]> = {
    cathedral: ['tuomiokirkko', 'cathedral'],
    cityhall: ['kaupungintalo', 'city hall'],
    'city hall': ['kaupungintalo', 'city hall'],
    markethall: ['kauppahalli', 'market hall'],
    'market hall': ['kauppahalli', 'market hall'],
    theatre: ['teatteri', 'theatre', 'saari'],
    theater: ['teatteri', 'theatre', 'saari'],
    library: ['saari', 'teatteri'],
    start: ['kauppatori', 'toripolliisi'],
    toripolliisi: ['kauppatori', 'toripolliisi'],
  };

  window.__OULU_DEBUG__ = {
    teleport: (nameOrIdx: string | number) => {
      hud.hideModal();
      debugPhotoCam = null;
      if (cameraRig.photoMode) {
        cameraRig.photoMode = false;
        hud.setPhotoMode(false);
      }

      let matchedLm: LandmarkMeta | null = null;
      let targetIdx = 0;

      if (typeof nameOrIdx === 'number') {
        if (Number.isInteger(nameOrIdx) && nameOrIdx >= 0 && nameOrIdx < track.meta.landmarks.length) {
          matchedLm = track.meta.landmarks[nameOrIdx];
          targetIdx = matchedLm.trackIdx ?? 0;
        } else {
          targetIdx = Math.round(nameOrIdx);
        }
      } else {
        const q = nameOrIdx.trim().toLowerCase();
        const expanded = landmarkAliases[q] ?? [q];
        matchedLm =
          track.meta.landmarks.find((lm) => {
            const hay = `${lm.name} ${lm.sub}`.toLowerCase();
            return expanded.some((token) => hay.includes(token));
          }) ?? null;
        if (matchedLm) {
          targetIdx = matchedLm.trackIdx ?? 0;
        } else if (!Number.isNaN(Number(q))) {
          targetIdx = Math.round(Number(q));
        }
      }

      const sample = physics.teleportToTrackIndex(targetIdx);
      visualFX.reset();
      lapTracker.reset(sample.s);
      ghost.startRecording();
      syncCarRigFromPhysics();
      cameraRig.reset(physics.position, physics.getForwardVector());
      hud.setCameraLabel(cameraRig.getLabel());
      if (matchedLm) hud.showLandmark(matchedLm);
      racePhase = 'racing';

      // Render immediately for deterministic single-frame verification
      cameraRig.update(
        0.016,
        sceneManager.camera,
        physics.position,
        physics.getForwardVector(forwardVec),
        physics.getRightVector(rightVec),
        0,
        0
      );
      sceneManager.updateEnvironment(performance.now() * 0.001, physics.position, false);
      sceneManager.render();

      return {
        landmark: matchedLm ? matchedLm.name : getNearestLandmarkName(physics.position),
        trackIdx: sample.index,
        pos: [round2(physics.position.x), round2(physics.position.y), round2(physics.position.z)],
      };
    },

    setPhotoCam: (posArr: [number, number, number], lookAtArr: [number, number, number]) => {
      hud.hideModal();
      cameraRig.photoMode = true;
      hud.setPhotoMode(true);
      hud.setCameraLabel(cameraRig.getLabel());
      debugPhotoCam = {
        pos: new THREE.Vector3(posArr[0], posArr[1], posArr[2]),
        lookAt: new THREE.Vector3(lookAtArr[0], lookAtArr[1], lookAtArr[2]),
      };
      sceneManager.camera.fov = 52;
      sceneManager.camera.updateProjectionMatrix();
      sceneManager.camera.position.copy(debugPhotoCam.pos);
      sceneManager.camera.lookAt(debugPhotoCam.lookAt);
      sceneManager.updateEnvironment(performance.now() * 0.001, debugPhotoCam.lookAt, false);
      sceneManager.render();
    },

    setSun: (deg: number) => {
      sceneManager.setSunElevationDeg(deg, true);
      const actual = sceneManager.getSunElevationDeg();
      hud.setSunSliderDeg(actual);
      sceneManager.render();
      return actual;
    },

    setHudHidden: (hidden: boolean) => {
      return hud.setHudHidden(hidden, true);
    },

    setPaint: (hexOrIdx: string | number) => {
      const hex =
        typeof hexOrIdx === 'number'
          ? PORSCHE_PAINTS[((hexOrIdx % PORSCHE_PAINTS.length) + PORSCHE_PAINTS.length) % PORSCHE_PAINTS.length].hex
          : hexOrIdx;
      sceneManager.setPaintColor(hex);
      sceneManager.render();
    },

    getStats: () => ({
      fps: Math.round(fpsAvg * 10) / 10,
      draws: sceneManager.lastDrawCalls,
      triangles: sceneManager.lastTriangles,
      speedKmh: Math.round(lastSpeedKmh * 10) / 10,
      gear: physics.gear,
      pos: [round2(physics.position.x), round2(physics.position.y), round2(physics.position.z)],
      landmark: getNearestLandmarkName(physics.position),
      sunDeg: sceneManager.getSunElevationDeg(),
      photoMode: cameraRig.photoMode,
      racePhase,
      landmarks: track.meta.landmarks.map((l) => ({
        name: l.name,
        pos: l.pos,
        trackIdx: l.trackIdx,
      })),
    }),

    startRaceImmediate: () => {
      hud.hideModal();
      startRace(true);
      syncCarRigFromPhysics();
    },

    setControlInput: (input: Partial<CarInput> | null) => {
      if (input === null) {
        debugControlInput = null;
      } else {
        debugControlInput = {
          throttle: input.throttle ?? 0,
          brake: input.brake ?? 0,
          steer: input.steer ?? 0,
          handbrake: Boolean(input.handbrake),
          isAnalog: Boolean(input.isAnalog || input.inputSource === 'wheel'),
          inputSource: input.inputSource,
        };
      }
    },

    setControllerType: (type: ControllerType) => {
      inputController.setControllerType(type);
      const status = inputController.getStatus();
      hud.setControllerStatus(status);
      return status;
    },

    getControllerStatus: () => inputController.getStatus(),

    setHandlingMode: (mode: HandlingMode) => {
      const next = physics.setHandlingMode(mode);
      saveHandlingMode(physics.handlingMode);
      hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
      return next;
    },

    setCameraMode: (mode: CameraMode) => {
      debugPhotoCam = null;
      if (cameraRig.photoMode) {
        cameraRig.photoMode = false;
        hud.setPhotoMode(false);
      }
      cameraRig.setMode(mode);
      const label = cameraRig.getLabel();
      hud.setCameraLabel(label);
      return label;
    },

    setSpeed: (speedKmh: number) => {
      physics.setSpeedMs(speedKmh / 3.6);
      lastSpeedKmh = Math.abs(speedKmh);
    },

    setCarPose: (trackIdx: number, lateralOffset = 0, yawOffsetDeg = 0, speedKmh = 0) => {
      hud.hideModal();
      debugPhotoCam = null;
      if (cameraRig.photoMode) {
        cameraRig.photoMode = false;
        hud.setPhotoMode(false);
      }
      const sample = physics.setPose(
        trackIdx,
        lateralOffset,
        THREE.MathUtils.degToRad(yawOffsetDeg),
        speedKmh / 3.6
      );
      visualFX.reset();
      lapTracker.reset(sample.s);
      ghost.startRecording();
      syncCarRigFromPhysics();
      cameraRig.reset(physics.position, physics.getForwardVector());
      hud.setCameraLabel(cameraRig.getLabel());
      racePhase = 'racing';
      lastSpeedKmh = Math.abs(speedKmh);
    },

    resetTelemetryCounters: () => {
      physics.resetTelemetryCounters();
    },

    getPhysicsTelemetry: () => {
      const speedMs = Math.hypot(physics.velocity.x, physics.velocity.z);
      const sample = track.projectPoint(physics.position);
      const upcomingCorner = track.getUpcomingCorner(sample.index);
      return {
        speedKmh: round2(speedMs * 3.6),
        speedMs: round2(speedMs),
        gear: physics.gear,
        rpm: Math.round(physics.rpm),
        lateralOffset: round2(sample.lateralOffset),
        trackHalfWidth: track.halfWidth,
        maxLat: round2(physics.maxLateralOffset),
        slipAngleDeg: round2(physics.slipAngleDeg),
        yawRateDeg: round2(THREE.MathUtils.radToDeg(physics.yawRate)),
        lateralG: round2(physics.lateralG),
        longG: round2(physics.longG),
        steerInput: round2(physics.steerInput),
        steerAngleDeg: round2(THREE.MathUtils.radToDeg(physics.steerAngle)),
        tireSlip: round2(physics.tireSlip),
        braking: physics.braking,
        escActive: physics.escActive,
        handlingMode: physics.handlingMode,
        wallContact: physics.wallContact,
        wallHits: physics.wallHits,
        wallImpact: round2(physics.wallImpact),
        trackIdx: sample.index,
        s: round2(sample.s),
        totalLength: round2(track.totalLength),
        lap: lapTracker.currentLap,
        lapTime: round2(lapTracker.lapTime),
        bestLap: lapTracker.bestLap !== null ? round2(lapTracker.bestLap) : null,
        lastLap: lapTracker.lastLap !== null ? round2(lapTracker.lastLap) : null,
        pos: [round2(physics.position.x), round2(physics.position.y), round2(physics.position.z)],
        yawDeg: round2(THREE.MathUtils.radToDeg(physics.yaw)),
        upcomingCorner,
      };
    },
  };

  function frame(now: number): void {
    requestAnimationFrame(frame);

    const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;
    const instFps = 1 / dt;
    fpsAvg = fpsAvg * 0.92 + instFps * 0.08;

    const inPhotoMode = cameraRig.photoMode;

    let countdownLabel = '';
    if (!inPhotoMode && racePhase === 'countdown') {
      countdownTimer -= dt;
      if (countdownTimer > 1.8) countdownLabel = '3';
      else if (countdownTimer > 0.9) countdownLabel = '2';
      else if (countdownTimer > 0.0) countdownLabel = '1';
      else {
        racePhase = 'racing';
        countdownLabel = 'GO!';
      }
    } else if (!inPhotoMode && racePhase === 'racing' && lapTracker.lapTime < 0.85) {
      countdownLabel = 'GO!';
    }

    const input = gatherDrivingInput();

    const controlsEnabled = racePhase === 'racing' && !inPhotoMode;
    const telemetry = inPhotoMode
      ? {
          speedKmh: Math.hypot(physics.velocity.x, physics.velocity.z) * 3.6,
          speedMs: Math.hypot(physics.velocity.x, physics.velocity.z),
          rpm: physics.rpm,
          gear: physics.gear,
          braking: false,
          tireSlip: 0,
          trackSample: track.projectPoint(physics.position),
          yawRateDeg: 0,
          slipAngleDeg: 0,
          lateralG: 0,
          longG: 0,
          steerInput: 0,
          steerAngleDeg: 0,
          escActive: false,
          wallContact: false,
          wallHits: physics.wallHits,
          wallImpact: 0,
          handlingMode: physics.handlingMode,
        }
      : physics.step(dt, input, controlsEnabled);

    lastSpeedKmh = telemetry.speedKmh;
    syncCarRigFromPhysics();

    visualFX.update(
      dt,
      physics.position,
      physics.yaw,
      physics.velocity,
      telemetry.speedMs,
      telemetry.tireSlip,
      telemetry.braking,
      controlsEnabled
    );

    const lapState = lapTracker.update(
      dt,
      telemetry.trackSample.s,
      track.totalLength,
      physics.position,
      track.meta.landmarks,
      controlsEnabled
    );

    if (controlsEnabled) {
      ghost.recordSample(dt, lapTracker.lapTime, telemetry.trackSample.s, physics.position, physics.yaw);
    }
    if (lapState.newLapCompleted && lapTracker.lastLap !== null) {
      ghost.finishLap(lapTracker.lastLap);
      hud.setGhostLabel(ghost.getLabel());
    }
    if (lapState.landmarkHit && !inPhotoMode) {
      hud.showLandmark(lapState.landmarkHit);
    }
    if (lapTracker.finished && racePhase === 'racing') {
      racePhase = 'finished';
      hud.showFinishModal(lapTracker.bestLap, lapTracker.totalLaps);
    }

    const onStartGridApproach =
      lapTracker.currentLap === 1 && lapTracker.lapTime < 6.0 && telemetry.trackSample.s > track.totalLength - 40;
    const ghostState = ghost.update(
      lapTracker.lapTime,
      onStartGridApproach ? 0 : telemetry.trackSample.s,
      !inPhotoMode && (racePhase === 'racing' || racePhase === 'countdown')
    );

    physics.getForwardVector(forwardVec);
    physics.getRightVector(rightVec);

    if (inPhotoMode) {
      if (debugPhotoCam) {
        sceneManager.camera.position.copy(debugPhotoCam.pos);
        sceneManager.camera.lookAt(debugPhotoCam.lookAt);
      } else {
        cameraRig.updatePhotoMode(dt, sceneManager.camera, {
          fwd: (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0),
          right: (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0),
          up: (keys.has('KeyE') ? 1 : 0) - (keys.has('KeyQ') ? 1 : 0),
          fast: keys.has('ShiftLeft') || keys.has('ShiftRight'),
        });
      }
    } else if (racePhase === 'menu') {
      const t = now * 0.00028;
      const orbitR = 7.0;
      sceneManager.camera.position.set(
        physics.position.x + Math.sin(t) * orbitR,
        physics.position.y + 2.25,
        physics.position.z + Math.cos(t) * orbitR
      );
      sceneManager.camera.lookAt(physics.position.x, physics.position.y + 0.9, physics.position.z);
    } else {
      cameraRig.update(dt, sceneManager.camera, physics.position, forwardVec, rightVec, telemetry.speedMs, physics.steerInput, {
        velocity: physics.velocity,
        yawRate: physics.yawRate,
        longG: telemetry.longG,
        wallImpact: telemetry.wallImpact,
      });
    }

    const shadowFocus = inPhotoMode
      ? debugPhotoCam
        ? debugPhotoCam.lookAt
        : sceneManager.camera.position
      : physics.position;
    sceneManager.updateEnvironment(now * 0.001, shadowFocus, telemetry.braking);
    audio.update(
      telemetry.rpm,
      controlsEnabled || racePhase === 'countdown' ? input.throttle : 0,
      telemetry.gear,
      telemetry.tireSlip,
      telemetry.speedKmh,
      telemetry.braking
    );

    sceneManager.render();

    const upcomingCorner = controlsEnabled
      ? track.getUpcomingCorner(telemetry.trackSample.index, Math.max(125, telemetry.speedMs * 3.1))
      : undefined;

    hud.update({
      dt,
      fps: fpsAvg,
      drawCalls: sceneManager.lastDrawCalls,
      speedKmh: telemetry.speedKmh,
      rpm: telemetry.rpm,
      gear: telemetry.gear,
      lap: lapTracker.currentLap,
      totalLaps: lapTracker.totalLaps,
      lapTime: lapTracker.lapTime,
      bestLap: lapTracker.bestLap,
      lastLap: lapTracker.lastLap,
      ghostDeltaSec: controlsEnabled && !onStartGridApproach ? ghostState.deltaSec : null,
      carX: physics.position.x,
      carZ: physics.position.z,
      carYaw: physics.yaw,
      aheadCurvature: telemetry.trackSample.aheadCurvature,
      upcomingCorner,
      countdownLabel,
      controller: inputController.getStatus(),
    });
  }

  requestAnimationFrame(frame);
}

void bootstrap();
