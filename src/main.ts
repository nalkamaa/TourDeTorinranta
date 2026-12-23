import * as THREE from 'three';
import './style.css';
import { CameraMode, CameraRig } from './game/CameraRig';
import { OpponentSoundSource, SoundListener } from './game/OpponentAudio';
import { WEATHER_STORAGE_KEY, Weather, parseWeather, weatherGrip } from './game/Weather';
import { EngineAudio } from './game/EngineAudio';
import { GhostCar } from './game/GhostCar';
import { CarRig, GoldenHourScene, PORSCHE_PAINTS } from './game/GoldenHourScene';
import { GameMode, HUD, KidsFinishInfo, PodiumEntry } from './game/HUD';
import { buildDriftArena } from './game/DriftArena';
import { DriftArenaScene } from './game/DriftArenaScene';
import { DriftHUD } from './game/DriftHUD';
import {
  DRIFT_ASSIST_VALUE,
  DRIFT_STORAGE_KEY,
  DriftAssistLevel,
  DriftProgress,
  DriftScorer,
  DriftSessionKind,
  driftLevelFor,
  freshDriftProgress,
  parseDriftProgress,
  recordDriftRun,
  serializeDriftProgress,
} from './game/DriftScoring';
import { AwardCeremony, PODIUM_SPOT_Z } from './game/AwardCeremony';
import { PODIUM_TRACK_DISTANCE_M, PodiumGuide, nextStuckTime, podiumDriveDone } from './game/PodiumGuide';
import {
  KIDS_CUP_STORAGE_KEY,
  KIDS_PRACTICE,
  KidsCupProgress,
  KidsLevel,
  freshKidsProgress,
  getKidsLevel,
  kidsOpponentPace,
  parseKidsProgress,
  recordKidsResult,
  selectKidsLevel,
  serializeKidsProgress,
} from './game/KidsCup';
import {
  FACTORY_PAINTS,
  FinishedRun,
  GARAGE_STORAGE_KEY,
  GarageState,
  PRIZES,
  applyPrize,
  awardPackages,
  freshGarage,
  getPaint,
  openPackage,
  packagesFor,
  parseGarage,
  seedFromKidsCup,
  selectHorn,
  selectPaint,
  selectSticker,
  serializeGarage,
} from './game/Garage';
import { GarageHUD } from './game/GarageHUD';
import { GarageScene } from './game/GarageScene';
import { CarStickers } from './game/CarStickers';
import { ControllerStatus, ControllerType, InputController, canHonk } from './game/InputController';
import { CarInput, EASY_TOP_SPEED_MS, HandlingMode, PorschePhysics } from './game/PorschePhysics';
import { LandmarkMeta, LapTracker, TrackSpline, UpcomingCorner } from './game/TrackSpline';
import { VisualFX } from './game/VisualFX';
import { resolveCarContacts } from './game/CarContacts';
import { OPPONENT_ROSTER, cloneCarRig, pickOpponentPaints, setTaillights, syncRigFromPhysics } from './game/OpponentCars';
import { AIDriver, TrafficCar, buildRacingLine, handlingPaceScale } from './game/RaceAI';
import { RaceDirector, RaceEntrant, StandingRow, buildGrid } from './game/RaceDirector';
import { NightCarState, NightLights, TIME_OF_DAY_STORAGE_KEY, TimeOfDay, parseTimeOfDay } from './game/NightLighting';
import { DriftAutopilot } from './game/DriftAutopilot';

interface OuluDebugStats {
  fps: number;
  draws: number;
  triangles: number;
  speedKmh: number;
  gear: number;
  pos: [number, number, number];
  landmark: string | null;
  sunDeg: number;
  /** Time of day the user picked on the start screen (free races / practice). */
  timeOfDay: TimeOfDay;
  /** Weather the user picked on the start screen (free races / practice). */
  weather: Weather;
  /** Conditions actually on screen (a Kids Cup level sets its own). */
  sceneTimeOfDay: TimeOfDay;
  sceneWeather: Weather;
  surfaceGrip: number;
  opponentVoices: Array<string | null>;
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

interface OuluRaceState {
  kidsLevel: number | null;
  active: boolean;
  fieldSize: number;
  racePhase: string;
  raceTime: number;
  playerPosition: number;
  carContacts: number;
  standings: StandingRow[];
  opponents: Array<{
    id: string;
    name: string;
    color: string;
    speedKmh: number;
    s: number;
    lateral: number;
    lap: number;
    aiMode: string;
    wallHits: number;
    handlingMode: HandlingMode;
    pos: [number, number, number];
    visible: boolean;
  }>;
}

interface OuluDebugAPI {
  teleport: (nameOrIdx: string | number) => { landmark: string | null; trackIdx: number; pos: [number, number, number] };
  setPhotoCam: (posArr: [number, number, number], lookAtArr: [number, number, number]) => void;
  setSun: (deg: number) => number;
  setTimeOfDay: (tod: TimeOfDay) => TimeOfDay;
  setWeather: (weather: Weather) => Weather;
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
  // Race with AI opponents
  setRaceField: (opponents: number) => number;
  getRaceState: () => OuluRaceState;
  setAutopilot: (enabled: boolean, style?: 'steady' | 'floorIt') => boolean;
  fastForward: (seconds: number) => OuluRaceState;
  // Kids Cup career (Easy mode)
  getKidsCup: () => KidsCupProgress;
  setKidsCup: (progress: Partial<KidsCupProgress> | null) => KidsCupProgress;
  selectKidsLevel: (level: number) => KidsCupProgress;
  showCeremony: () => boolean;
  endCeremony: () => void;
  // Drift Academy
  setGameMode: (mode: GameMode) => GameMode;
  setDriftKind: (kind: DriftSessionKind) => DriftSessionKind;
  getDriftState: () => OuluDriftState;
  getDriftProgress: () => DriftProgress;
  setDriftProgress: (progress: Partial<DriftProgress> | null) => DriftProgress;
  endDriftSession: () => void;
  setDriftAutopilot: (enabled: boolean) => boolean;
  /** QA: shorten the running drift challenge clock (seconds left). */
  setDriftTimeLeft: (seconds: number) => number | null;
  // My Garage
  getGarage: () => GarageState;
  setGarage: (state: Partial<GarageState> | null) => GarageState;
  openGarage: () => boolean;
  closeGarage: () => void;
}

interface OuluDriftState {
  gameMode: GameMode;
  racePhase: string;
  level: DriftAssistLevel;
  assist: number | null;
  kind: DriftSessionKind;
  score: number;
  liveScore: number;
  chain: number;
  multiplier: number;
  drifting: boolean;
  angleDeg: number;
  timeLeft: number | null;
  stars: number;
  zone: string | null;
  stats: DriftScorer['stats'] | null;
  speedKmh: number;
  s: number;
  lateral: number;
  wallHits: number;
  pos: [number, number, number];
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

const FIELD_STORAGE_KEY = 'oulu_race_field';
const FIELD_CHOICES = [0, 3, 5];

function loadSavedRaceField(): number {
  try {
    const val = Number(localStorage.getItem(FIELD_STORAGE_KEY));
    if (localStorage.getItem(FIELD_STORAGE_KEY) !== null && FIELD_CHOICES.includes(val)) return val;
  } catch {
    // Ignore sandbox errors
  }
  return 5;
}

function saveRaceField(count: number): void {
  try {
    localStorage.setItem(FIELD_STORAGE_KEY, `${count}`);
  } catch {
    // Ignore sandbox errors
  }
}

function loadKidsProgress(): KidsCupProgress {
  try {
    return parseKidsProgress(localStorage.getItem(KIDS_CUP_STORAGE_KEY));
  } catch {
    return freshKidsProgress();
  }
}

function saveKidsProgress(p: KidsCupProgress): void {
  try {
    localStorage.setItem(KIDS_CUP_STORAGE_KEY, serializeKidsProgress(p));
  } catch {
    // Ignore sandbox errors
  }
}

function formatRaceTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
}

function loadSavedWeather(): Weather {
  try {
    return parseWeather(localStorage.getItem(WEATHER_STORAGE_KEY));
  } catch {
    return 'dry';
  }
}

function saveWeather(w: Weather): void {
  try {
    localStorage.setItem(WEATHER_STORAGE_KEY, w);
  } catch {
    // Ignore sandbox errors
  }
}

function loadGarage(): GarageState {
  try {
    return parseGarage(localStorage.getItem(GARAGE_STORAGE_KEY));
  } catch {
    return freshGarage();
  }
}


function saveGarage(s: GarageState): void {
  try {
    localStorage.setItem(GARAGE_STORAGE_KEY, serializeGarage(s));
  } catch {
    // Storage blocked: prizes last for this session only.
  }
}

const GAME_MODE_STORAGE_KEY = 'oulu_game_mode';

function loadSavedGameMode(): GameMode {
  try {
    return localStorage.getItem(GAME_MODE_STORAGE_KEY) === 'drift' ? 'drift' : 'circuit';
  } catch {
    return 'circuit';
  }
}

function saveGameMode(mode: GameMode): void {
  try {
    localStorage.setItem(GAME_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore sandbox errors
  }
}

function loadDriftProgress(): DriftProgress {
  try {
    return parseDriftProgress(localStorage.getItem(DRIFT_STORAGE_KEY));
  } catch {
    return freshDriftProgress();
  }
}

function saveDriftProgress(p: DriftProgress): void {
  try {
    localStorage.setItem(DRIFT_STORAGE_KEY, serializeDriftProgress(p));
  } catch {
    // Ignore sandbox errors
  }
}

function loadSavedTimeOfDay(): TimeOfDay {
  try {
    return parseTimeOfDay(localStorage.getItem(TIME_OF_DAY_STORAGE_KEY));
  } catch {
    return 'golden';
  }
}

function saveTimeOfDay(tod: TimeOfDay): void {
  try {
    localStorage.setItem(TIME_OF_DAY_STORAGE_KEY, tod);
  } catch {
    // Ignore sandbox errors
  }
}

interface Opponent {
  id: string;
  name: string;
  physics: PorschePhysics;
  driver: AIDriver;
  rig: CarRig;
  color: string;
  braking: boolean;
  throttle: number;
}

const IDLE_INPUT: CarInput = { throttle: 0, brake: 0, steer: 0, handbrake: false };

async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const hudRoot = document.getElementById('hud-root') as HTMLElement;

  const sceneManager = new GoldenHourScene(canvas);
  let timeOfDay = loadSavedTimeOfDay();
  let weather = loadSavedWeather();
  /** Conditions on screen right now: the selected Kids Cup level's, otherwise the user's choice. */
  let sceneTod: TimeOfDay = timeOfDay;
  let sceneWeather: Weather = weather;
  sceneManager.setNightMode(sceneTod === 'night');
  sceneManager.setWinterMode(weather === 'winter');
  let nightLights: NightLights | null = null;
  const nightCars: NightCarState[] = [];
  const audio = new EngineAudio();
  const cameraRig = new CameraRig();
  const lapTracker = new LapTracker();

  let track: TrackSpline;
  let forwardTrack: TrackSpline;
  let reverseTrack: TrackSpline;
  let trackReversed = false;
  let physics: PorschePhysics;
  let carRig: CarRig;
  let ghost: GhostCar;
  let visualFX: VisualFX;

  let racePhase: 'menu' | 'countdown' | 'racing' | 'podium' | 'finished' | 'ceremony' | 'garage' = 'menu';
  let countdownTimer = 0;

  // Deterministic PhotoCam lock & injected driving controls set via window.__OULU_DEBUG__
  let debugPhotoCam: { pos: THREE.Vector3; lookAt: THREE.Vector3 } | null = null;
  let debugControlInput: CarInput | null = null;

  // Race field: AI opponents driving their own PorschePhysics 911s
  let raceFieldSize = loadSavedRaceField();
  let opponents: Opponent[] = [];
  let activeOpponents: Opponent[] = [];
  let director: RaceDirector | null = null;
  let carContacts = 0;
  let currentPaintHex = PORSCHE_PAINTS[0].hex;
  let playerAutopilot: AIDriver | null = null;
  let autopilotFloorIt = false;
  let racingLine: number[] = [];
  let reverseRacingLine: number[] = [];

  // Kids Cup career: five levels in Easy (Kids) mode, progress kept in localStorage.
  let kidsProgress = loadKidsProgress();
  /** My Garage: prizes found, unopened packages and the look of the player's car. */
  let garage = loadGarage();
  let stickers: CarStickers;
  let garageScene: GarageScene | null = null;
  /** Kids Cup level of the race on track (null in free races / practice). */
  let raceKidsLevel: KidsLevel | null = null;
  let lastKidsFinish: KidsFinishInfo | null = null;
  let ceremony: AwardCeremony | null = null;
  /** Kids Cup champion's drive to the marked spot in front of the podium (phase 'podium'). */
  let podiumGuide: PodiumGuide | null = null;
  const podiumSpot = new THREE.Vector3();
  /** Ground direction from the marker back towards the finish line (ceremony local +z). */
  const podiumDir = new THREE.Vector3();
  let podiumElapsed = 0;
  let podiumStuck = 0;
  const ceremonyFocus = new THREE.Vector3();

  // Drift Academy: a second car physics on the harbour drift pad. `physics` points at whichever car the
  // chosen game mode drives, so controls, reset and handling changes always act on the visible car.
  let gameMode: GameMode = loadSavedGameMode();
  const driftLayout = buildDriftArena();
  const driftTrack = new TrackSpline(driftLayout.meta);
  let streetPhysics: PorschePhysics;
  let driftPhysics: PorschePhysics;
  let driftScene: DriftArenaScene;
  let driftHud: DriftHUD;
  let driftScorer: DriftScorer | null = null;
  let driftProgress = loadDriftProgress();
  let driftWallHits = 0;
  let driftAutopilot = false;

  /** Level chosen on the start screen, when Easy (Kids) mode races the Kids Cup. */
  function selectedKidsLevel(): KidsLevel | null {
    if (gameMode === 'drift' || physics?.handlingMode !== 'easy' || kidsProgress.selected === KIDS_PRACTICE) return null;
    return getKidsLevel(kidsProgress.selected);
  }

  /** Opponents for the next race: the Kids Cup level in Easy mode, the Race Field choice otherwise. */
  function effectiveFieldSize(): number {
    if (physics?.handlingMode === 'easy') return selectedKidsLevel()?.opponents ?? 0;
    return raceFieldSize;
  }

  function afterHandlingChange(): void {
    saveHandlingMode(physics.handlingMode);
    hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
    if (gameMode === 'drift') {
      applyDriftSetup();
      // A new assist level is a new run: restart rather than mix levels in one score.
      if (driftScorer && (racePhase === 'racing' || racePhase === 'countdown')) startDrift();
    }
    previewGrid();
  }

  const keys = new Set<string>();
  let draggingCam = false;
  let lastPointerX = 0;
  let lastPointerY = 0;

  const inputController = new InputController({
    onStartOrRestart: () => {
      if (!physics) return;
      if (racePhase === 'ceremony') {
        endCeremony();
        return;
      }
      if (racePhase === 'podium') {
        startCeremony();
        return;
      }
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
      afterHandlingChange();
    },
    onCycleGhost: () => {
      if (!ghost) return;
      ghost.cycleMode();
      hud.setGhostLabel(ghost.getLabel());
    },
    onResetCar: () => {
      if (!physics) return;
      resetCarToTrack();
    },
    onExitToMenu: () => {
      if (!physics) return;
      exitToMenu();
    },
    onHorn: () => audio.playHorn(garage.horn),
  });

  /** R / Back / Reset button: put the car back on the course; drift zones are not graded across a reset. */
  function resetCarToTrack(): void {
    physics.resetToNearestTrack();
    visualFX?.reset();
    driftScorer?.resync();
  }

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
      afterHandlingChange();
      return physics.getHandlingLabel();
    },
    onSelectHandling: (mode) => {
      if (!physics) {
        saveHandlingMode(mode);
        return mode === 'easy' ? 'Easy (Kids)' : mode === 'track' ? 'GT3 Track' : 'GT3 Sport';
      }
      physics.setHandlingMode(mode);
      afterHandlingChange();
      return physics.getHandlingLabel();
    },
    onResetCar: () => {
      if (physics) resetCarToTrack();
    },
    onExitToMenu: () => {
      exitToMenu();
    },
    onToggleAudio: () => audio.toggleMute(),
    onSelectPaint: (hex) => {
      const paint = FACTORY_PAINTS.find((p) => p.hex === hex);
      if (paint) updateGarage(selectPaint(garage, paint.id));
    },
    onSelectRaceField: (count) => {
      raceFieldSize = FIELD_CHOICES.includes(count) ? count : 5;
      saveRaceField(raceFieldSize);
      previewGrid();
      return raceFieldSize;
    },
    onSunElevation: (deg) => sceneManager.setSunElevationDeg(deg),
    onSelectTimeOfDay: (tod) => applyTimeOfDay(tod),
    onSelectWeather: (w) => applyWeather(w),
    onTeleportLandmark: (lm: LandmarkMeta) => handleTeleportLandmark(lm),
    onSelectKidsLevel: (level) => {
      kidsProgress = selectKidsLevel(kidsProgress, level);
      saveKidsProgress(kidsProgress);
      previewGrid();
      return kidsProgress;
    },
    onCeremonyContinue: () => endCeremony(),
    onSelectGameMode: (mode) => setGameMode(mode),
    onOpenGarage: () => {
      openGarage();
    },
  });

  const garageHud = new GarageHUD(hudRoot, {
    onPaint: (id) => updateGarage(selectPaint(garage, id)),
    onSticker: (slot, id) => {
      updateGarage(selectSticker(garage, slot, id));
      garageScene?.focus(slot);
    },
    onHorn: (id) => {
      updateGarage(selectHorn(garage, id));
      audio.playHorn(garage.horn);
    },
    onSlot: (slot) => garageScene?.focus(slot),
    onOpenPackage: () => {
      const { state, prize } = openPackage(garage, Math.random());
      if (prize) {
        updateGarage(state);
        audio.playPrizeChime();
      }
      return prize;
    },
    onApplyPrize: (id) => {
      updateGarage(applyPrize(garage, id));
      const kind = PRIZES.find((p) => p.id === id)?.kind;
      if (kind === 'sticker') garageScene?.focus('hood');
      if (kind === 'horn') audio.playHorn(garage.horn);
    },
    onExit: () => {
      exitToMenu();
    },
  });

  /** Take the car to the garage (from the start or finish screen). Leaving goes through exitToMenu. */
  function openGarage(): boolean {
    if (!physics || (racePhase !== 'menu' && racePhase !== 'finished')) return false;
    audio.init();
    debugPhotoCam = null;
    if (cameraRig.photoMode) {
      cameraRig.photoMode = false;
      hud.setPhotoMode(false);
    }
    audio.setEngineOff(true);
    audio.update(900, 0, 1, 0, 0, false);
    audio.updateOpponents([], null);
    driftHud.hideResults();
    hud.hideModal();
    hudRoot.classList.add('garage-active');
    // The night scene lights the car through its materials: switch that off while indoors.
    nightLights?.setEnabled(false);
    garageScene ??= new GarageScene(sceneManager.renderer);
    garageScene.enter(carRig);
    racePhase = 'garage';
    garageHud.show(garage);
    return true;
  }

  /** Hand out the packages for a run driven to the end; returns how many now wait to be opened (0 if it earned none). */
  function grantPackages(run: FinishedRun): number {
    const earned = packagesFor(run);
    if (earned === 0) return 0;
    updateGarage(awardPackages(garage, earned));
    return garage.packages;
  }

  function leaveGarage(): void {
    if (racePhase !== 'garage') return;
    garageScene?.exit();
    garageHud.hide();
    hudRoot.classList.remove('garage-active');
    audio.setEngineOff(false);
    applyConditions();
  }

  /** Switch golden hour / night, persist it and refresh the start screen. */
  function applyTimeOfDay(tod: TimeOfDay): TimeOfDay {
    timeOfDay = parseTimeOfDay(tod);
    saveTimeOfDay(timeOfDay);
    applyConditions();
    return timeOfDay;
  }

  /** Switch dry / winter, persist it and refresh the start screen. */
  function applyWeather(w: Weather): Weather {
    weather = parseWeather(w);
    saveWeather(weather);
    applyConditions();
    return weather;
  }

  /**
   * Put the right light and road on screen: a Kids Cup level brings its own (levels alternate day
   * and night, the last ones on snow); free races and practice use the start-screen choices.
   */
  function applyConditions(): void {
    const lv = selectedKidsLevel();
    sceneTod = lv ? lv.timeOfDay : timeOfDay;
    sceneWeather = lv ? lv.weather : weather;
    sceneManager.setNightMode(sceneTod === 'night');
    sceneManager.setWinterMode(sceneWeather === 'winter');
    nightLights?.setEnabled(sceneTod === 'night');
    nightLights?.setHeadlightGain(sceneWeather === 'winter' ? 0.6 : 1);
    const grip = weatherGrip(sceneWeather);
    for (const p of [physics, streetPhysics, driftPhysics]) if (p) p.surfaceGrip = grip;
    for (const op of opponents) op.physics.surfaceGrip = grip;
    hud.setConditions(sceneTod, sceneWeather, lv ? lv.level : null);
  }

  /** Store the garage and dress the player's car. Only call once the rivals and ghost have been cloned from it. */
  function updateGarage(next: GarageState): void {
    garage = next;
    saveGarage(garage);
    const paint = getPaint(garage.paint);
    currentPaintHex = paint.hex;
    sceneManager.setPaint(paint);
    hud.setActivePaint(paint.hex);
    stickers.set(garage.stickers);
    nightLights?.patchScene(carRig.root);
    hud.setGaragePackages(garage.packages);
    if (racePhase === 'garage') garageHud.update(garage);
    applyOpponentPaints();
  }

  function syncCarRigFromPhysics(): void {
    syncRigFromPhysics(carRig, physics);
  }

  /** Give each active opponent a factory colour that differs clearly from the player's paint. */
  function applyOpponentPaints(): void {
    const paints = pickOpponentPaints(currentPaintHex, opponents.length);
    opponents.forEach((op, i) => {
      const paint = paints[i % Math.max(1, paints.length)];
      if (!paint) return;
      op.color = paint.hex;
      op.rig.paintMat?.color.set(paint.hex);
    });
    if (director) {
      for (const e of director.entrants) {
        e.color = e.isPlayer ? currentPaintHex : opponents.find((op) => op.id === e.id)?.color ?? e.color;
      }
    }
  }

  /** Leave race mode (e.g. after a minimap teleport): opponents disappear until the next start. */
  function leaveRaceField(): void {
    director = null;
    raceKidsLevel = null;
    lastKidsFinish = null;
    endPodiumDrive();
    physics.easyTopSpeedMs = EASY_TOP_SPEED_MS;
    hud.setRaceTitle('Oulu Street GP');
    activeOpponents = [];
    for (const op of opponents) op.rig.root.visible = false;
    hud.setStandingsVisible(false);
  }

  /** On the start / finish screen, line the chosen field up on the grid behind the menu camera. */
  function previewGrid(): void {
    if (!physics || (racePhase !== 'menu' && racePhase !== 'finished')) return;
    if (gameMode === 'drift') {
      physics.resetToStart();
      syncCarRigFromPhysics();
      return;
    }
    setupRaceField();
    syncCarRigFromPhysics();
  }

  /** Drive the street circuit either way round. Kids Cup reverse levels use the reversed line. */
  function useTrackDirection(reversed: boolean): void {
    if (reversed === trackReversed) return;
    trackReversed = reversed;
    track = reversed ? reverseTrack : forwardTrack;
    const line = reversed ? reverseRacingLine : racingLine;
    const key = reversed ? 'reverse' : 'forward';
    streetPhysics.setTrack(track);
    ghost.setTrack(track, key);
    for (const op of opponents) {
      op.physics.setTrack(track);
      op.driver.setTrack(track, line);
    }
  }

  function setupRaceField(): void {
    useTrackDirection(selectedKidsLevel()?.reversed ?? false);
    applyConditions();
    const count = Math.min(effectiveFieldSize(), opponents.length);
    if (count <= 0) {
      leaveRaceField();
      physics.resetToStart();
      if (physics.handlingMode === 'easy') hud.setRaceTitle('Kids Cup • Practice');
      return;
    }
    raceKidsLevel = selectedKidsLevel();
    lastKidsFinish = null;
    endPodiumDrive();
    const topSpeed = raceKidsLevel?.topSpeedMs ?? EASY_TOP_SPEED_MS;
    physics.easyTopSpeedMs = topSpeed;
    hud.setRaceTitle(raceKidsLevel ? `Kids Cup • Level ${raceKidsLevel.level}` : 'Oulu Street GP');
    applyOpponentPaints();
    activeOpponents = opponents.slice(0, count);
    for (const op of opponents) op.rig.root.visible = activeOpponents.includes(op);

    // Opponents fill the grid from pole; the player starts from the back.
    const grid = buildGrid(count + 1);
    const playerSlot = grid[count];
    physics.resetToGrid(playerSlot.backM, playerSlot.lateralM);
    activeOpponents.forEach((op, i) => {
      op.physics.setHandlingMode(physics.handlingMode);
      op.physics.easyTopSpeedMs = topSpeed;
      op.physics.resetToGrid(grid[i].backM, grid[i].lateralM);
      op.physics.step(0, IDLE_INPUT, false);
      op.driver.paceScale = raceKidsLevel ? raceKidsLevel.pace : handlingPaceScale(physics.handlingMode);
      op.driver.reset();
      op.braking = false;
      syncRigFromPhysics(op.rig, op.physics);
    });

    const entrants: RaceEntrant[] = [
      { id: 'player', name: 'You', color: currentPaintHex, isPlayer: true },
      ...activeOpponents.map((op) => ({ id: op.id, name: op.name, color: op.color, isPlayer: false })),
    ];
    director = new RaceDirector(entrants, track.totalLength, lapTracker.totalLaps);
    const initialS: Record<string, number> = { player: physics.trackSample.s };
    for (const op of activeOpponents) initialS[op.id] = op.physics.trackSample.s;
    director.reset(initialS);
    carContacts = 0;
    hud.setStandingsVisible(true);
  }

  function startRace(immediate = false): void {
    if (ceremony?.active) stopCeremony();
    endPodiumDrive();
    if (gameMode === 'drift') {
      startDrift(immediate);
      return;
    }
    audio.init();
    debugPhotoCam = null;
    if (cameraRig.photoMode) {
      cameraRig.photoMode = false;
      hud.setPhotoMode(false);
    }
    setupRaceField();
    playerAutopilot?.reset();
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

  function driftLevel(): DriftAssistLevel {
    return driftLevelFor(physics.handlingMode);
  }

  /** Drift assist follows the Driving Assist choice; refresh the start-screen section too. */
  function applyDriftSetup(): void {
    driftPhysics.setHandlingMode(physics.handlingMode);
    driftPhysics.driftAssist = DRIFT_ASSIST_VALUE[driftLevel()];
    driftHud.setProgress(driftProgress, driftLevel());
    hud.setDriftStartLabel(driftProgress.kind === 'free' ? 'Start Free Drift' : 'Start Drift Challenge');
  }

  function setDriftKind(kind: DriftSessionKind): DriftSessionKind {
    driftProgress = { ...driftProgress, kind };
    saveDriftProgress(driftProgress);
    applyDriftSetup();
    return kind;
  }

  /** Switch between the street circuit and the Drift Academy (from the start / finish screen only). */
  function setGameMode(mode: GameMode): GameMode {
    if (mode === gameMode || (racePhase !== 'menu' && racePhase !== 'finished')) {
      hud.setGameMode(gameMode);
      return gameMode;
    }
    const handling = physics.handlingMode;
    gameMode = mode;
    saveGameMode(mode);
    driftScorer = null;
    driftHud.setVisible(false);
    driftHud.hideResults();
    hud.setDriftRunning(false);
    visualFX.reset();
    if (mode === 'drift') {
      leaveRaceField();
      physics = driftPhysics;
      physics.setHandlingMode(handling);
      ghost.root.visible = false;
      cameraRig.velocityFollow = 0.75;
      applyDriftSetup();
    } else {
      physics = streetPhysics;
      physics.setHandlingMode(handling);
      cameraRig.velocityFollow = 0.48;
    }
    racePhase = 'menu';
    applyConditions();
    hud.setGameMode(mode);
    hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
    previewGrid();
    syncCarRigFromPhysics();
    cameraRig.reset(physics.position, physics.getForwardVector());
    return mode;
  }

  function startDrift(immediate = false): void {
    audio.init();
    debugPhotoCam = null;
    if (cameraRig.photoMode) {
      cameraRig.photoMode = false;
      hud.setPhotoMode(false);
    }
    hud.hideModal();
    applyDriftSetup();
    physics.resetToStart();
    physics.step(0, IDLE_INPUT, false);
    visualFX.reset();
    driftScene.skidMarks.clear();
    driftWallHits = physics.wallHits;
    driftScorer = new DriftScorer(driftLayout.zones, driftLayout.clips, driftLevel(), driftProgress.kind);
    driftHud.begin(driftScorer);
    driftHud.setVisible(true);
    hud.setDriftRunning(true);
    ghost.root.visible = false;
    syncCarRigFromPhysics();
    cameraRig.reset(physics.position, physics.getForwardVector());
    hud.setCameraLabel(cameraRig.getLabel());
    racePhase = immediate ? 'racing' : 'countdown';
    countdownTimer = immediate ? 0 : 2.6;
  }

  /** Clock ran out (challenge) or Esc: store the run and show the results. An unfinished challenge isn't scored. */
  function endDriftSession(): void {
    if (!driftScorer) return;
    const scorer = driftScorer;
    const wasRunning = racePhase === 'racing';
    racePhase = 'finished';
    hud.setDriftRunning(false);
    driftHud.setVisible(false);
    if (scorer.kind === 'challenge' && !scorer.finished) {
      driftScorer = null;
      previewGrid();
      hud.showStartMenu();
      return;
    }
    const result = recordDriftRun(driftProgress, scorer);
    driftProgress = result.progress;
    saveDriftProgress(driftProgress);
    driftHud.setProgress(driftProgress, scorer.level);
    driftHud.showResults(scorer, result);
    const waiting =
      wasRunning && scorer.kind === 'challenge'
        ? grantPackages({ kind: 'drift', score: Math.round(scorer.total), stars: scorer.stars })
        : 0;
    driftHud.setFinishPackages(waiting);
    if ((result.newBest && scorer.total > 0) || result.newBadges.includes('three-stars')) audio.playFanfare();
  }

  /**
   * Esc / wheel Back: leave whatever is running (race, countdown, drift session, results, podium drive,
   * award ceremony, photo mode) and return to the start menu with the grid ready for the next run.
   * Unfinished runs are not recorded. Returns false when already on the menu.
   */
  function exitToMenu(): boolean {
    if (!physics || (racePhase === 'menu' && !cameraRig.photoMode)) return false;
    leaveGarage();
    if (ceremony?.active) stopCeremony();
    endPodiumDrive();
    if (cameraRig.photoMode) {
      cameraRig.photoMode = false;
      hud.setPhotoMode(false);
    }
    debugPhotoCam = null;
    keys.clear();
    driftScorer = null;
    driftHud.setVisible(false);
    driftHud.hideResults();
    hud.setDriftRunning(false);
    hud.hideCeremony();
    visualFX.reset();
    audio.updateOpponents([], null);
    racePhase = 'menu';
    countdownTimer = 0;
    previewGrid();
    syncCarRigFromPhysics();
    cameraRig.reset(physics.position, physics.getForwardVector());
    hud.setCameraLabel(cameraRig.getLabel());
    hud.showStartMenu();
    return true;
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
    if (gameMode === 'drift') setGameMode('circuit');
    useTrackDirection(false); // landmark track indices refer to the forward direction
    debugPhotoCam = null;
    hud.showLandmark(lm);
    if (cameraRig.photoMode) {
      cameraRig.focusOnPoint(new THREE.Vector3(...lm.pos));
    } else {
      audio.init();
      leaveRaceField();
      const idx = lm.trackIdx ?? 0;
      const sample = physics.teleportToTrackIndex(idx);
      visualFX?.reset();
      lapTracker.reset(sample.s);
      ghost.startRecording();
      cameraRig.reset(physics.position, physics.getForwardVector());
      racePhase = 'racing';
    }
  }

  function gatherDrivingInput(dt: number): CarInput {
    const polled = inputController.poll(keys, {
      racePhase,
      inPhotoMode: cameraRig.photoMode,
    });
    if (debugControlInput) {
      return debugControlInput;
    }
    if (driftAutopilot && gameMode === 'drift' && racePhase === 'racing') {
      return driftBot.input(dt);
    }
    if (playerAutopilot && racePhase === 'racing') {
      const ai = playerAutopilot.computeInput(dt, buildTraffic(), director?.raceTime ?? lapTracker.lapTime);
      // 'floorIt' QA style drives like a kid: throttle pinned, Easy assists handle the corners.
      return autopilotFloorIt ? { ...ai, throttle: 1, brake: 0 } : ai;
    }
    return polled;
  }

  function buildTraffic(): TrafficCar[] {
    const sample = physics.trackSample;
    const traffic: TrafficCar[] = [];
    // After the player's flag their car is parked on the line and drops out of contact; AI ignores it.
    if (racePhase !== 'finished') {
      traffic.push({
        id: 'player',
        s: sample.s,
        lateral: sample.lateralOffset,
        speedMs: Math.hypot(physics.velocity.x, physics.velocity.z),
      });
    }
    for (const op of activeOpponents) {
      const os = op.physics.trackSample;
      traffic.push({
        id: op.id,
        s: os.s,
        lateral: os.lateralOffset,
        speedMs: Math.hypot(op.physics.velocity.x, op.physics.velocity.z),
      });
    }
    return traffic;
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
    if (racePhase === 'garage' && e.code !== 'Escape' && e.code !== 'KeyM') return;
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
      afterHandlingChange();
    } else if (e.code === 'KeyP' && physics) {
      togglePhotoMode();
    } else if (e.code === 'KeyG' && ghost) {
      ghost.cycleMode();
      hud.setGhostLabel(ghost.getLabel());
    } else if (e.code === 'KeyH') {
      hud.toggleHudHidden();
    } else if (e.code === 'KeyF') {
      if (!e.repeat && canHonk({ racePhase, inPhotoMode: cameraRig.photoMode })) audio.playHorn(garage.horn);
    } else if (e.code === 'KeyR' && physics && racePhase === 'racing' && !cameraRig.photoMode) {
      resetCarToTrack();
    } else if (e.code === 'Escape' && physics) {
      e.preventDefault();
      exitToMenu();
    } else if (e.code === 'KeyM') {
      hud.setAudioMuted(audio.toggleMute());
    } else if (e.code === 'Enter' && physics && racePhase === 'podium') {
      startCeremony();
    } else if (e.code === 'Enter' && physics && racePhase === 'ceremony') {
      endCeremony();
    } else if (e.code === 'Enter' && physics && (racePhase === 'menu' || racePhase === 'finished')) {
      hud.hideModal();
      startRace();
    }
  });
  window.addEventListener('keyup', (e) => keys.delete(e.code));

  // Load Blender assets + track metadata
  track = await TrackSpline.load('./track_meta.json');
  forwardTrack = track;
  reverseTrack = track.reversed();
  physics = new PorschePhysics(track);
  streetPhysics = physics;
  const savedMode = loadSavedHandlingMode();
  physics.setHandlingMode(savedMode);
  driftPhysics = new PorschePhysics(driftTrack);
  driftPhysics.setHandlingMode(savedMode);
  carRig = await sceneManager.loadWorldAndCar(track.meta);
  driftScene = new DriftArenaScene(driftTrack, driftLayout, {
    asphalt: sceneManager.createArenaAsphalt(),
    barrier: sceneManager.findMaterial('Mat_BarrierConcrete'),
    seawall: sceneManager.findMaterial('Mat_Seawall'),
    ground: sceneManager.findMaterial('Mat_CobblePlaza'),
  });
  sceneManager.scene.add(driftScene.group);
  driftHud = new DriftHUD(hudRoot, driftLayout, {
    onSelectKind: (kind) => setDriftKind(kind),
    onRetry: () => startRace(),
    onMenu: () => {
      exitToMenu();
    },
    onOpenGarage: () => {
      openGarage();
    },
  });
  hud.mountDriftSection(driftHud.section);
  const driftBot = new DriftAutopilot(driftTrack, driftPhysics);
  racingLine = buildRacingLine(forwardTrack);
  reverseRacingLine = buildRacingLine(reverseTrack);
  sceneManager.setRacingLine(racingLine, forwardTrack.curvatures);
  opponents = OPPONENT_ROSTER.map((profile) => {
    const oppPhysics = new PorschePhysics(track);
    oppPhysics.setHandlingMode(savedMode);
    const rig = cloneCarRig(carRig, '#ffffff');
    rig.root.visible = false;
    sceneManager.scene.add(rig.root);
    return {
      id: profile.id,
      name: profile.name,
      physics: oppPhysics,
      driver: new AIDriver(profile.id, track, oppPhysics, profile.personality, racingLine),
      rig,
      color: '#ffffff',
      braking: false,
      throttle: 0,
    };
  });
  sceneManager.sharpCars.push(carRig.root, ...opponents.map((op) => op.rig.root));
  visualFX = new VisualFX(sceneManager.scene, carRig.root);
  ghost = new GhostCar(carRig.root, track);
  sceneManager.scene.add(ghost.root);
  stickers = new CarStickers(carRig);
  updateGarage(seedFromKidsCup(garage, kidsProgress));

  hud.initMinimap(track.meta);
  hud.setGhostLabel(ghost.getLabel());
  hud.setHandlingLabel(physics.getHandlingLabel(), physics.handlingMode);
  hud.setControllerStatus(inputController.getStatus());
  hud.setRaceField(raceFieldSize);
  hud.setKidsCup(kidsProgress);
  nightLights = new NightLights(sceneManager.scene, [...track.meta.props.lamps, ...driftLayout.lamps], {
    maxCars: 1 + opponents.length,
  });
  nightLights.patchScene(sceneManager.scene);
  nightCars.push({ rig: carRig, active: true, braking: false });
  for (const op of opponents) nightCars.push({ rig: op.rig, active: false, braking: false });
  applyTimeOfDay(timeOfDay);
  if (gameMode === 'drift') {
    physics = driftPhysics;
    ghost.root.visible = false;
    cameraRig.velocityFollow = 0.75;
    applyDriftSetup();
    physics.resetToStart();
  } else {
    setupRaceField();
  }
  hud.setGameMode(gameMode);
  driftHud.setProgress(driftProgress, driftLevelFor(physics.handlingMode));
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
      if (gameMode === 'drift') setGameMode('circuit');
      useTrackDirection(false); // landmark and index lookups below use the forward direction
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

      leaveRaceField();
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

    setTimeOfDay: (tod: TimeOfDay) => {
      const applied = applyTimeOfDay(tod);
      sceneManager.render();
      return applied;
    },

    setWeather: (w: Weather) => {
      const applied = applyWeather(w);
      sceneManager.render();
      return applied;
    },

    setHudHidden: (hidden: boolean) => {
      return hud.setHudHidden(hidden, true);
    },

    setPaint: (hexOrIdx: string | number) => {
      const hex =
        typeof hexOrIdx === 'number'
          ? PORSCHE_PAINTS[((hexOrIdx % PORSCHE_PAINTS.length) + PORSCHE_PAINTS.length) % PORSCHE_PAINTS.length].hex
          : hexOrIdx;
      currentPaintHex = hex;
      sceneManager.setPaintColor(hex);
      applyOpponentPaints();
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
      timeOfDay,
      weather,
      sceneTimeOfDay: sceneTod,
      sceneWeather,
      surfaceGrip: physics.surfaceGrip,
      opponentVoices: audio.getOpponentVoiceAssignment(),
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
      afterHandlingChange();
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
      leaveRaceField();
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
      const activeTrack = gameMode === 'drift' ? driftTrack : track;
      const sample = activeTrack.projectPoint(physics.position);
      const upcomingCorner = activeTrack.getUpcomingCorner(sample.index);
      return {
        speedKmh: round2(speedMs * 3.6),
        speedMs: round2(speedMs),
        gear: physics.gear,
        rpm: Math.round(physics.rpm),
        lateralOffset: round2(sample.lateralOffset),
        trackHalfWidth: activeTrack.halfWidth,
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
        totalLength: round2(activeTrack.totalLength),
        lap: lapTracker.currentLap,
        lapTime: round2(lapTracker.lapTime),
        bestLap: lapTracker.bestLap !== null ? round2(lapTracker.bestLap) : null,
        lastLap: lapTracker.lastLap !== null ? round2(lapTracker.lastLap) : null,
        pos: [round2(physics.position.x), round2(physics.position.y), round2(physics.position.z)],
        yawDeg: round2(THREE.MathUtils.radToDeg(physics.yaw)),
        upcomingCorner,
      };
    },

    setRaceField: (count: number) => {
      raceFieldSize = FIELD_CHOICES.includes(count) ? count : 5;
      saveRaceField(raceFieldSize);
      hud.setRaceField(raceFieldSize);
      previewGrid();
      return raceFieldSize;
    },

    getRaceState: () => getRaceState(),

    setAutopilot: (enabled: boolean, style: 'steady' | 'floorIt' = 'steady') => {
      autopilotFloorIt = enabled && style === 'floorIt';
      playerAutopilot = enabled
        ? new AIDriver('player', track, physics, { skill: 0.97, laneBias: 0, aggression: 0.7, seed: 7 }, trackReversed ? reverseRacingLine : racingLine)
        : null;
      playerAutopilot?.reset();
      return playerAutopilot !== null;
    },

    getGarage: () => garage,
    setGarage: (state) => {
      updateGarage(parseGarage(JSON.stringify({ ...(state ? garage : freshGarage()), ...state })));
      return garage;
    },
    openGarage: () => openGarage(),
    closeGarage: () => {
      if (racePhase === 'garage') exitToMenu();
    },
    getKidsCup: () => kidsProgress,

    setKidsCup: (progress: Partial<KidsCupProgress> | null) => {
      kidsProgress = progress ? parseKidsProgress(JSON.stringify({ ...kidsProgress, ...progress })) : freshKidsProgress();
      saveKidsProgress(kidsProgress);
      hud.setKidsCup(kidsProgress);
      previewGrid();
      return kidsProgress;
    },

    selectKidsLevel: (level: number) => {
      kidsProgress = selectKidsLevel(kidsProgress, level);
      saveKidsProgress(kidsProgress);
      hud.setKidsCup(kidsProgress);
      previewGrid();
      return kidsProgress;
    },

    showCeremony: () => startCeremony(),

    endCeremony: () => endCeremony(),

    setGameMode: (mode: GameMode) => setGameMode(mode),

    setDriftKind: (kind: DriftSessionKind) => setDriftKind(kind),

    getDriftState: () => getDriftState(),

    getDriftProgress: () => driftProgress,

    setDriftProgress: (progress: Partial<DriftProgress> | null) => {
      driftProgress = progress ? parseDriftProgress(JSON.stringify({ ...driftProgress, ...progress })) : freshDriftProgress();
      saveDriftProgress(driftProgress);
      if (gameMode === 'drift') applyDriftSetup();
      return driftProgress;
    },

    endDriftSession: () => endDriftSession(),

    setDriftTimeLeft: (seconds: number) => {
      if (!driftScorer || driftScorer.kind !== 'challenge' || driftScorer.finished) return null;
      driftScorer.timeLeft = Math.max(0, seconds);
      return driftScorer.timeLeft;
    },
    setDriftAutopilot: (enabled: boolean) => {
      driftAutopilot = enabled;
      return driftAutopilot;
    },

    fastForward: (seconds: number) => {
      // Deterministic headless simulation at 60 Hz (no rendering), for QA of full races.
      const steps = Math.max(0, Math.round(seconds * 60));
      for (let i = 0; i < steps; i++) {
        tick(1 / 60, lastTime, false);
      }
      return getRaceState();
    },
  };

  function updateFxView(): void {
    const { camera, renderer } = sceneManager;
    visualFX.setView(camera, window.innerHeight * renderer.getPixelRatio(), sceneManager.keyLightDirection(), sceneManager.isNight(), sceneManager.isWinter());
    visualFX.leaveSkids = gameMode !== 'drift'; // the harbour pad draws its own
  }

  function getDriftState(): OuluDriftState {
    const sc = driftScorer;
    const sample = physics.trackSample;
    return {
      gameMode,
      racePhase,
      level: driftLevel(),
      assist: physics.driftAssist,
      kind: sc?.kind ?? driftProgress.kind,
      score: Math.round(sc?.total ?? 0),
      liveScore: sc?.liveScore ?? 0,
      chain: sc?.chainPoints ?? 0,
      multiplier: sc?.multiplier ?? 1,
      drifting: sc?.drifting ?? false,
      angleDeg: round2(Math.abs(physics.slipAngleDeg)),
      timeLeft: sc && Number.isFinite(sc.timeLeft) ? round2(sc.timeLeft) : null,
      stars: sc?.stars ?? 0,
      zone: sc?.activeZone?.name ?? null,
      stats: sc ? { ...sc.stats, zoneGrades: [...sc.stats.zoneGrades] } : null,
      speedKmh: round2(Math.hypot(physics.velocity.x, physics.velocity.z) * 3.6),
      s: round2(sample.s),
      lateral: round2(sample.lateralOffset),
      wallHits: physics.wallHits,
      pos: [round2(physics.position.x), round2(physics.position.y), round2(physics.position.z)],
    };
  }

  function getRaceState(): OuluRaceState {
    const standings = director?.getStandings() ?? [];
    return {
      kidsLevel: raceKidsLevel?.level ?? null,
      active: director !== null,
      fieldSize: activeOpponents.length + 1,
      racePhase,
      raceTime: round2(director?.raceTime ?? 0),
      playerPosition: director?.getPlayerPosition() ?? 0,
      carContacts,
      standings,
      opponents: activeOpponents.map((op) => {
        const row = standings.find((r) => r.id === op.id);
        const p = op.physics;
        return {
          id: op.id,
          name: op.name,
          color: op.color,
          speedKmh: round2(Math.hypot(p.velocity.x, p.velocity.z) * 3.6),
          s: round2(p.trackSample.s),
          lateral: round2(p.trackSample.lateralOffset),
          lap: row?.lap ?? 1,
          aiMode: op.driver.debug.mode,
          wallHits: p.wallHits,
          handlingMode: p.handlingMode,
          pos: [round2(p.position.x), round2(p.position.y), round2(p.position.z)],
          visible: op.rig.root.visible,
        };
      }),
    };
  }

  /** Step every AI opponent, resolve car-to-car contact and advance race timing. */
  function updateOpponents(dt: number, inPhotoMode: boolean): void {
    if (!director || activeOpponents.length === 0) return;
    if (inPhotoMode) {
      for (const op of activeOpponents) syncRigFromPhysics(op.rig, op.physics);
      return;
    }

    // Opponents keep lapping after the player's flag (cool-down) but never move on a fresh grid preview.
    const aiDriving = racePhase === 'racing' || (racePhase === 'finished' && director.isFinished('player'));
    const traffic = aiDriving ? buildTraffic() : [];
    const playerProgress = director.getProgress('player');
    const basePace = handlingPaceScale(physics.handlingMode);

    for (const op of activeOpponents) {
      if (op.physics.handlingMode !== physics.handlingMode) op.physics.setHandlingMode(physics.handlingMode);
      let pace = basePace;
      if (raceKidsLevel && physics.handlingMode === 'easy') {
        // Kids Cup: level pace; rivals wait less (and push harder) on every level.
        pace = racePhase === 'racing'
          ? kidsOpponentPace(raceKidsLevel, director.getProgress(op.id) - playerProgress)
          : raceKidsLevel.pace;
      } else if (physics.handlingMode === 'easy' && racePhase === 'racing') {
        // Easy (Kids): gentle catch-up so the pack stays within reach.
        const gapM = director.getProgress(op.id) - playerProgress;
        pace *= 1 + THREE.MathUtils.clamp(-gapM / 2500, -0.06, 0.03);
      }
      if (director.isFinished(op.id)) pace *= 0.8; // cool-down lap
      op.driver.paceScale = pace;

      const input = aiDriving ? op.driver.computeInput(dt, traffic, director.raceTime) : IDLE_INPUT;
      const tel = op.physics.step(dt, input, aiDriving);
      op.braking = tel.braking;
      op.throttle = input.throttle;
    }

    if (aiDriving) {
      const bodies = racePhase === 'racing'
        ? [physics, ...activeOpponents.map((op) => op.physics)]
        : activeOpponents.map((op) => op.physics);
      carContacts += resolveCarContacts(bodies).length;
    }

    const sById: Record<string, number> = { player: physics.trackSample.s };
    for (const op of activeOpponents) sById[op.id] = op.physics.trackSample.s;
    const justFinished = director.update(dt, sById, aiDriving);
    if (racePhase === 'finished' && justFinished.length > 0) {
      hud.showRaceFinishModal(director.getStandings(), lapTracker.bestLap, lapTracker.totalLaps, lastKidsFinish);
    }

    for (const op of activeOpponents) {
      syncRigFromPhysics(op.rig, op.physics);
      setTaillights(op.rig, op.braking, sceneTod === 'night');
    }
  }

  const opponentSoundSources: OpponentSoundSource[] = [];
  const soundListener: SoundListener = { x: 0, y: 0, z: 0, rightX: 1, rightZ: 0, fwdX: 0, fwdZ: -1, vx: 0, vz: 0 };
  const camRight = new THREE.Vector3();
  const camFwd = new THREE.Vector3();

  /** Spatial engine sound of the rivals around the camera (nearest few get a voice). */
  function updateOpponentAudio(inPhotoMode: boolean): void {
    // Rivals are parked out of sight during the champion's drive to the podium: keep their engines quiet.
    const audible = director && activeOpponents.length > 0 && racePhase !== 'menu' && racePhase !== 'podium';
    if (!audible) {
      audio.updateOpponents([], null);
      return;
    }
    const cam = sceneManager.camera;
    cam.getWorldDirection(camFwd);
    camFwd.y = 0;
    if (camFwd.lengthSq() < 1e-6) camFwd.set(0, 0, -1);
    camFwd.normalize();
    camRight.set(-camFwd.z, 0, camFwd.x);
    soundListener.x = cam.position.x;
    soundListener.y = cam.position.y;
    soundListener.z = cam.position.z;
    soundListener.fwdX = camFwd.x;
    soundListener.fwdZ = camFwd.z;
    soundListener.rightX = camRight.x;
    soundListener.rightZ = camRight.z;
    soundListener.vx = inPhotoMode ? 0 : physics.velocity.x;
    soundListener.vz = inPhotoMode ? 0 : physics.velocity.z;
    opponentSoundSources.length = activeOpponents.length;
    activeOpponents.forEach((op, i) => {
      const src = (opponentSoundSources[i] ??= { id: op.id, x: 0, y: 0, z: 0, vx: 0, vz: 0, rpm: 0, throttle: 0 });
      src.id = op.id;
      src.x = op.physics.position.x;
      src.y = op.physics.position.y;
      src.z = op.physics.position.z;
      src.vx = inPhotoMode ? 0 : op.physics.velocity.x;
      src.vz = inPhotoMode ? 0 : op.physics.velocity.z;
      src.rpm = op.physics.rpm;
      src.throttle = op.throttle;
    });
    audio.updateOpponents(opponentSoundSources, soundListener);
  }

  /** Podium centre and facing on the start straight a little past the line (front faces back down the road). */
  function podiumLayout(): { center: THREE.Vector3; yaw: number } {
    let idx = 0;
    while (idx < track.count - 1 && track.distances[idx] < PODIUM_TRACK_DISTANCE_M) idx++;
    const center = track.points[idx].clone();
    center.y = track.projectPoint(center, idx).elevation;
    const tang = track.tangents[idx];
    return { center, yaw: Math.atan2(-tang.x, -tang.z) };
  }

  /** Kids Cup champion keeps the wheel and drives to the marked spot in front of the podium. */
  function startPodiumDrive(): void {
    racePhase = 'podium';
    podiumElapsed = 0;
    podiumStuck = 0;
    for (const op of opponents) op.rig.root.visible = false;
    const { center, yaw } = podiumLayout();
    podiumDir.set(Math.sin(yaw), 0, Math.cos(yaw));
    podiumSpot.set(center.x + podiumDir.x * PODIUM_SPOT_Z, 0, center.z + podiumDir.z * PODIUM_SPOT_Z);
    podiumSpot.y = track.projectPoint(podiumSpot).elevation;
    podiumGuide ??= new PodiumGuide(sceneManager.scene);
    podiumGuide.place(podiumSpot, yaw);
    hud.setPodiumGuide('');
  }

  function endPodiumDrive(): void {
    podiumGuide?.hide();
    hud.setPodiumGuide(null);
  }

  /** One frame of the drive to the podium. Returns true once the ceremony has started. */
  function updatePodiumDrive(dt: number): boolean {
    podiumElapsed += dt;
    const dx = physics.position.x - podiumSpot.x;
    const dz = physics.position.z - podiumSpot.z;
    const distance = Math.hypot(dx, dz);
    // Past the marker = the car has rolled beyond it towards the podium (podium direction = -local z).
    const passedSpot = dx * -podiumDir.x + dz * -podiumDir.z > 0.5;
    const speed = Math.hypot(physics.velocity.x, physics.velocity.z);
    podiumStuck = nextStuckTime(podiumStuck, speed, dt);
    podiumGuide?.update(dt);
    if (podiumDriveDone(distance, speed, passedSpot, podiumStuck, podiumElapsed)) return startCeremony();
    const hint = podiumStuck > 2 ? 'Stuck? Press Enter to skip the drive' : 'Brake for the gold marker';
    hud.setPodiumGuide(`${hint} • ${Math.round(distance)} m`);
    return false;
  }

  /** Kids Cup champion: podium with the winner and the next two finishers, trophy, confetti, fireworks. */
  function startCeremony(): boolean {
    if (!director) return false;
    endPodiumDrive();
    if (cameraRig.photoMode) {
      cameraRig.photoMode = false;
      hud.setPhotoMode(false);
    }
    ceremony ??= new AwardCeremony(sceneManager.scene);
    ceremony.onBurst = () => audio.playFireworkPop();
    const standings = director.getStandings();
    const rigFor = (id: string): CarRig | null =>
      id === 'player' ? carRig : opponents.find((op) => op.id === id)?.rig ?? null;
    const top = standings.slice(0, 3);
    for (const op of opponents) op.rig.root.visible = false;
    ghost.root.visible = false;
    visualFX.reset();

    const { center, yaw } = podiumLayout();
    ceremony.start(center, yaw, top.map((r) => rigFor(r.id)), sceneTod === 'night');
    for (const r of top) {
      const rig = rigFor(r.id);
      if (rig) setTaillights(rig, false, sceneTod === 'night');
    }
    racePhase = 'ceremony';
    audio.playFanfare();
    const podium: PodiumEntry[] = top.map((r) => ({
      name: r.isPlayer ? 'You' : r.name,
      color: r.color,
      time: r.finishTime !== null ? formatRaceTime(r.finishTime) : '',
    }));
    hud.hideModal();
    hud.showCeremony(podium);
    return true;
  }

  function stopCeremony(): void {
    if (!ceremony?.active) return;
    ceremony.stop();
    hud.hideCeremony();
  }

  /** Leave the ceremony back to the start screen, cars lined up for the next race. */
  function endCeremony(): void {
    if (racePhase !== 'ceremony') return;
    stopCeremony();
    racePhase = 'finished';
    const finish = lastKidsFinish;
    const standings = director?.getStandings() ?? null;
    previewGrid();
    if (standings && finish) {
      hud.showRaceFinishModal(standings, lapTracker.bestLap, lapTracker.totalLaps, finish);
      hud.setFinishPackages(garage.packages);
    } else {
      hud.setReady();
      hud.hideModal();
    }
  }

  function tickCeremony(dt: number, now: number, render: boolean): void {
    if (!ceremony) return;
    ceremony.update(dt, sceneManager.camera);
    if (!render) return;
    sceneManager.updateEnvironment(now * 0.001, ceremony.getFocus(ceremonyFocus), false);
    if (nightLights?.isEnabled()) {
      nightCars[0].braking = false;
      for (let i = 0; i < opponents.length; i++) {
        nightCars[i + 1].active = opponents[i].rig.root.visible;
        nightCars[i + 1].braking = false;
      }
      nightLights.update(dt, sceneManager.camera, window.innerHeight * sceneManager.renderer.getPixelRatio(), nightCars);
    }
    audio.update(900, 0, 1, 0, 0, false);
    audio.updateOpponents([], null);
    sceneManager.render();
  }

  /** One frame of the Drift Academy: car, scoring, skid marks, camera, lights, HUD. */
  function tickDrift(dt: number, now: number, render: boolean): void {
    const inPhotoMode = cameraRig.photoMode;
    let countdownLabel = '';
    if (!inPhotoMode && racePhase === 'countdown') {
      countdownTimer -= dt;
      if (countdownTimer > 1.8) countdownLabel = '3';
      else if (countdownTimer > 0.9) countdownLabel = '2';
      else if (countdownTimer > 0.0) countdownLabel = '1';
      else {
        racePhase = 'racing';
        countdownLabel = 'DRIFT!';
      }
    } else if (!inPhotoMode && racePhase === 'racing' && driftScorer && driftScorer.kind === 'challenge' && driftScorer.timeLeft > 89.2) {
      countdownLabel = 'DRIFT!';
    }

    const input = gatherDrivingInput(dt);
    const controlsEnabled = racePhase === 'racing' && !inPhotoMode;
    if (!inPhotoMode) physics.step(dt, input, controlsEnabled);
    const speedMs = Math.hypot(physics.velocity.x, physics.velocity.z);
    lastSpeedKmh = speedMs * 3.6;
    syncCarRigFromPhysics();
    physics.getForwardVector(forwardVec);
    physics.getRightVector(rightVec);

    if (driftScorer && controlsEnabled) {
      const wallHit = physics.wallHits > driftWallHits;
      driftWallHits = physics.wallHits;
      const events = driftScorer.update({
        dt,
        speedMs,
        slipAngleDeg: physics.slipAngleDeg,
        s: physics.trackSample.s,
        rearX: physics.position.x - forwardVec.x * 1.25,
        rearZ: physics.position.z - forwardVec.z * 1.25,
        wallHit,
      });
      for (const e of events) {
        if (e.type === 'clip') driftScene.flashClip(e.clip.id);
      }
      if (render) driftHud.handleEvents(events);
      if (driftScorer.finished) endDriftSession();
    }

    if (!render) return;

    updateFxView();
    visualFX.update(dt, physics.position, physics.yaw, physics.velocity, speedMs, physics.tireSlip, physics.braking, controlsEnabled);
    driftScene.update(dt);
    driftScene.skidMarks.update(dt, physics.position, forwardVec, rightVec, controlsEnabled ? physics.tireSlip : 0, physics.position.y + 0.05);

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
    } else if (racePhase === 'menu' || (racePhase === 'finished' && driftHud.resultsVisible)) {
      // Slow orbit around the parked car, a little wider than on the street so the pad and gates show.
      const t = now * 0.00022;
      const orbitR = 9.5;
      sceneManager.camera.position.set(
        physics.position.x + Math.sin(t) * orbitR,
        physics.position.y + 3.1,
        physics.position.z + Math.cos(t) * orbitR
      );
      sceneManager.camera.lookAt(physics.position.x, physics.position.y + 0.9, physics.position.z);
    } else {
      cameraRig.update(dt, sceneManager.camera, physics.position, forwardVec, rightVec, speedMs, physics.steerInput, {
        velocity: physics.velocity,
        yawRate: physics.yawRate,
        longG: physics.longG,
        wallImpact: physics.wallImpact,
      });
    }

    const shadowFocus = inPhotoMode ? (debugPhotoCam ? debugPhotoCam.lookAt : sceneManager.camera.position) : physics.position;
    sceneManager.updateEnvironment(now * 0.001, shadowFocus, physics.braking);
    if (nightLights?.isEnabled()) {
      nightCars[0].braking = physics.braking;
      for (let i = 1; i < nightCars.length; i++) nightCars[i].active = false;
      nightLights.update(dt, sceneManager.camera, window.innerHeight * sceneManager.renderer.getPixelRatio(), nightCars);
    }
    audio.update(
      physics.rpm,
      controlsEnabled || racePhase === 'countdown' ? input.throttle : 0,
      physics.gear,
      physics.tireSlip,
      lastSpeedKmh,
      physics.braking
    );
    sceneManager.render();

    hud.update({
      dt,
      fps: fpsAvg,
      drawCalls: sceneManager.lastDrawCalls,
      speedKmh: lastSpeedKmh,
      rpm: physics.rpm,
      gear: physics.gear,
      lap: 1,
      totalLaps: 1,
      lapTime: 0,
      bestLap: null,
      lastLap: null,
      ghostDeltaSec: null,
      carX: physics.position.x,
      carZ: physics.position.z,
      carYaw: physics.yaw,
      aheadCurvature: 0,
      countdownLabel,
      controller: inputController.getStatus(),
      standings: null,
      opponentDots: [],
    });
    if (driftScorer) {
      driftHud.update(
        driftScorer,
        dt,
        driftProgress.best[driftScorer.level],
        physics.position.x,
        physics.position.z,
        physics.yaw,
        physics.slipAngleDeg
      );
    }
  }

  function frame(now: number): void {
    requestAnimationFrame(frame);

    const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
    if (racePhase === 'racing') sceneManager.watchFrameRate((now - lastTime) / 1000);
    lastTime = now;
    const instFps = 1 / dt;
    fpsAvg = fpsAvg * 0.92 + instFps * 0.08;
    tick(dt, now, true);
  }

  function tick(dt: number, now: number, render: boolean): void {
    if (racePhase === 'garage') {
      inputController.poll(keys, { racePhase, inPhotoMode: false });
      // Back on the wheel may just have left the garage.
      if (render && racePhase === 'garage') garageScene?.render(dt);
      return;
    }
    if (racePhase === 'ceremony' && ceremony) {
      tickCeremony(dt, now, render);
      return;
    }
    if (racePhase === 'podium' && updatePodiumDrive(dt)) return;
    if (gameMode === 'drift') {
      tickDrift(dt, now, render);
      return;
    }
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

    const input = gatherDrivingInput(dt);

    const controlsEnabled = racePhase === 'racing' && !inPhotoMode;
    // The wheel stays live during the champion's drive to the podium, but lap timing does not run.
    const drivable = (racePhase === 'racing' || racePhase === 'podium') && !inPhotoMode;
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
      : physics.step(dt, input, drivable);

    lastSpeedKmh = telemetry.speedKmh;
    syncCarRigFromPhysics();
    updateOpponents(dt, inPhotoMode);

    if (render) updateFxView();
    if (render) visualFX.update(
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
      if (director) {
        director.markFinished('player');
        const standings = director.getStandings();
        grantPackages({ kind: 'race', position: director.getPlayerPosition(), rivals: activeOpponents.length });
        if (raceKidsLevel && physics.handlingMode === 'easy') {
          const outcome = recordKidsResult(kidsProgress, raceKidsLevel.level, director.getPlayerPosition());
          kidsProgress = outcome.progress;
          saveKidsProgress(kidsProgress);
          hud.setKidsCup(kidsProgress);
          lastKidsFinish = { level: raceKidsLevel.level, outcome };
          // Winning the final level: drive to the podium first; arriving there starts the ceremony.
          if (outcome.becameChampion) startPodiumDrive();
        }
        if (racePhase === 'finished') {
          hud.showRaceFinishModal(standings, lapTracker.bestLap, lapTracker.totalLaps, lastKidsFinish);
          hud.setFinishPackages(garage.packages);
        }
      } else {
        grantPackages({ kind: 'race', position: 1, rivals: 0 });
        hud.setFinishPackages(garage.packages);
        hud.showFinishModal(lapTracker.bestLap, lapTracker.totalLaps);
      }
    }

    const onStartGridApproach =
      lapTracker.currentLap === 1 && lapTracker.lapTime < 6.0 && telemetry.trackSample.s > track.totalLength - 40;
    const ghostState = ghost.update(
      lapTracker.lapTime,
      onStartGridApproach ? 0 : telemetry.trackSample.s,
      !inPhotoMode && (racePhase === 'racing' || racePhase === 'countdown')
    );

    if (!render) return;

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
    if (nightLights?.isEnabled()) {
      nightCars[0].braking = telemetry.braking;
      for (let i = 0; i < opponents.length; i++) {
        const op = opponents[i];
        nightCars[i + 1].active = activeOpponents.includes(op);
        nightCars[i + 1].braking = op.braking;
      }
      nightLights.update(dt, sceneManager.camera, window.innerHeight * sceneManager.renderer.getPixelRatio(), nightCars);
    }
    audio.update(
      telemetry.rpm,
      drivable || racePhase === 'countdown' ? input.throttle : 0,
      telemetry.gear,
      telemetry.tireSlip,
      telemetry.speedKmh,
      telemetry.braking
    );
    updateOpponentAudio(inPhotoMode);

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
      standings: director ? director.getStandings() : null,
      opponentDots: activeOpponents.map((op) => ({ x: op.physics.position.x, z: op.physics.position.z, color: op.color })),
    });
  }

  requestAnimationFrame(frame);
}

void bootstrap();
