import { PORSCHE_PAINTS } from './GoldenHourScene';
import type { TimeOfDay } from './NightLighting';
import type { Weather } from './Weather';
import { CONTROLLER_OPTIONS, ControllerStatus, ControllerType } from './InputController';
import { HandlingMode } from './PorschePhysics';
import { KIDS_LEVELS, KIDS_PRACTICE, KidsCupProgress, KidsRaceOutcome, getKidsLevel } from './KidsCup';
import { StandingRow } from './RaceDirector';
import { LandmarkMeta, TrackMeta, UpcomingCorner } from './TrackSpline';

export interface HudCallbacks {
  onStartRace: () => void;
  onRestartRace: () => void;
  onSelectController: (type: ControllerType) => ControllerStatus;
  onToggleController: () => ControllerStatus;
  onCycleCamera: () => string;
  onTogglePhotoMode: () => boolean;
  onCycleGhost: () => string;
  onToggleHandling: () => string;
  onSelectHandling: (mode: HandlingMode) => string;
  onResetCar: () => void;
  onExitToMenu: () => void;
  onToggleAudio: () => boolean;
  onSelectPaint: (hex: string) => void;
  onSunElevation: (deg: number) => void;
  onTeleportLandmark: (lm: LandmarkMeta) => void;
  onSelectRaceField: (opponents: number) => number;
  onSelectTimeOfDay: (tod: TimeOfDay) => TimeOfDay;
  onSelectWeather: (weather: Weather) => Weather;
  onSelectKidsLevel: (level: number) => KidsCupProgress;
  onCeremonyContinue: () => void;
  onSelectGameMode: (mode: GameMode) => GameMode;
  onOpenGarage: () => void;
}

/** Street Circuit (races, Kids Cup) or the Drift Academy practice pad. */
export type GameMode = 'circuit' | 'drift';

/** Kids Cup result shown on the finish screen. */
export interface KidsFinishInfo {
  level: number;
  outcome: KidsRaceOutcome;
}

/** Names on the award-ceremony podium. */
export interface PodiumEntry {
  name: string;
  color: string;
  time: string;
}

/** Time-of-day choices on the start screen. */
export const TIME_OF_DAY_OPTIONS: Array<{ tod: TimeOfDay; name: string; tag: string; sub: string }> = [
  { tod: 'golden', name: 'Golden Hour', tag: 'Sunset', sub: 'Low sun over the estuary' },
  { tod: 'night', name: 'Night', tag: 'Lights On', sub: 'Street lamps • Headlights' },
];

/** Weather choices on the start screen. */
export const WEATHER_OPTIONS: Array<{ weather: Weather; name: string; tag: string; sub: string }> = [
  { weather: 'dry', name: 'Dry', tag: 'Autumn', sub: 'Grippy asphalt' },
  { weather: 'winter', name: 'Winter', tag: '❄ Snow', sub: 'Packed snow • Slippery' },
];

/** Little condition chips for a Kids Cup level card. */
export function kidsConditionsLabel(tod: TimeOfDay, weather: Weather): string {
  const light = tod === 'night' ? '🌙 Night' : '☀️ Day';
  return weather === 'winter' ? `${light} • ❄️ Snow` : light;
}

/** Race field choices offered on the start screen (number of AI opponents). */
export const RACE_FIELD_OPTIONS: Array<{ opponents: number; name: string; tag: string; sub: string }> = [
  { opponents: 0, name: 'Time Trial', tag: 'Solo', sub: 'Just you & the Ghost' },
  { opponents: 3, name: '3 Rivals', tag: 'Race', sub: '4-car grid • Start P4' },
  { opponents: 5, name: '5 Rivals', tag: 'Full Grid', sub: '6-car grid • Start P6' },
];

export interface MinimapCarDot {
  x: number;
  z: number;
  color: string;
}

export class HUD {
  private readonly root: HTMLElement;
  private readonly fpsEl: HTMLElement;
  private readonly drawsEl: HTMLElement;
  private readonly lapCountEl: HTMLElement;
  private readonly lapCurrentEl: HTMLElement;
  private readonly lapBestEl: HTMLElement;
  private readonly lapLastEl: HTMLElement;
  private readonly ghostLabelEl: HTMLElement;
  private readonly ghostDeltaEl: HTMLElement;
  private readonly gearEl: HTMLElement;
  private readonly speedEl: HTMLElement;
  private readonly tachCtx: CanvasRenderingContext2D;
  private readonly minimapCanvas: HTMLCanvasElement;
  private readonly minimapCtx: CanvasRenderingContext2D;
  private readonly minimapTipEl: HTMLElement;
  private readonly landmarkBanner: HTMLElement;
  private readonly landmarkNameEl: HTMLElement;
  private readonly landmarkSubEl: HTMLElement;
  private readonly podiumGuideEl: HTMLElement;
  private readonly photoBannerEl: HTMLElement;
  private readonly turnCalloutEl: HTMLElement;
  private readonly countdownEl: HTMLElement;
  private readonly modalEl: HTMLElement;
  private readonly startBtn: HTMLButtonElement;
  private readonly loadingEl: HTMLElement;
  private readonly finishSummaryEl: HTMLElement;
  private readonly camBtn: HTMLButtonElement;
  private readonly photoBtn: HTMLButtonElement;
  private readonly ghostBtn: HTMLButtonElement;
  private readonly handlingBtn: HTMLButtonElement;
  private readonly controllerBtn: HTMLButtonElement;
  private readonly audioBtn: HTMLButtonElement;
  private readonly sunSlider: HTMLInputElement;
  private readonly sunValEl: HTMLElement;
  private readonly controllerCards = new Map<ControllerType, HTMLButtonElement>();
  private readonly handlingCards = new Map<HandlingMode, HTMLButtonElement>();
  private readonly fieldCards = new Map<number, HTMLButtonElement>();
  private readonly todCards = new Map<TimeOfDay, HTMLButtonElement>();
  private readonly weatherCards = new Map<Weather, HTMLButtonElement>();
  private weather: Weather = 'dry';
  private conditionsLockedBy: number | null = null;
  private readonly startBadgeEl: HTMLElement;
  private readonly sunControlEl: HTMLElement;
  private timeOfDay: TimeOfDay = 'golden';
  private readonly standingsEl: HTMLElement;
  private readonly standingsPosEl: HTMLElement;
  private readonly standingsListEl: HTMLElement;
  private standingsTimer = 0;
  private lastStandingsKey = '';
  private readonly modalWheelStatusEl: HTMLElement;
  private readonly controlsKbEl: HTMLElement;
  private readonly controlsWheelEl: HTMLElement;
  private readonly hudWheelStatusEl: HTMLElement;
  private readonly wheelSteerNeedleEl: HTMLElement;
  private readonly wheelGasFillEl: HTMLElement;
  private readonly wheelBrakeFillEl: HTMLElement;

  private lastControllerType: ControllerType | null = null;
  private lastWheelConnected: boolean | null = null;

  private trackMinX = -460;
  private trackMaxX = 460;
  private trackMinZ = -350;
  private trackMaxZ = 350;
  private minimapPoints: Array<{ x: number; y: number }> = [];
  private minimapLandmarks: Array<{ x: number; y: number; lm: LandmarkMeta }> = [];
  private hoveredLandmark: LandmarkMeta | null = null;
  private landmarkHideTimer = 0;
  private hudHidden = false;
  private modalIsRestart = false;
  private handlingMode: HandlingMode = 'easy';
  private kidsProgress: KidsCupProgress | null = null;
  private readonly kidsSectionEl: HTMLElement;
  private readonly kidsGridEl: HTMLElement;
  private readonly kidsStatusEl: HTMLElement;
  private readonly fieldSectionEl: HTMLElement;
  private readonly ceremonyEl: HTMLElement;
  private readonly ceremonyPodiumEl: HTMLElement;
  private readonly raceTitleEl: HTMLElement;
  private gameMode: GameMode = 'circuit';
  private driftStartLabel = 'Start Drift Challenge';
  private readonly modeCards = new Map<GameMode, HTMLButtonElement>();
  private readonly startTitleEl: HTMLElement;
  private readonly startTitleHtml: string;
  private readonly startDescHtml: string;

  constructor(root: HTMLElement, private readonly callbacks: HudCallbacks) {
    this.root = root;
    root.innerHTML = `
      <div class="hud-panel photo-restore-pill mono">Press H to show HUD</div>

      <div class="hud-top-left">
        <div class="hud-panel perf-pill mono">
          <span>FPS <strong id="hud-fps">60</strong></span>
          <span>DRAWS <strong id="hud-draws">--</strong></span>
        </div>
        <div class="hud-panel lap-box">
          <div class="lap-header">
            <span class="lap-title" id="hud-race-title">Oulu Street GP</span>
            <span class="lap-count mono" id="hud-lap">LAP 1 / 3</span>
          </div>
          <div class="lap-current mono" id="hud-time">0:00.00</div>
          <div class="lap-splits mono">
            <span>BEST <b id="hud-best">--:--.--</b></span>
            <span>LAST <b id="hud-last">--:--.--</b></span>
          </div>
          <div class="lap-ghost mono">
            <span id="hud-ghost-label">PACE 1:00.00</span>
            <span id="hud-delta">--</span>
          </div>
        </div>
        <div class="hud-panel standings-box hidden" id="hud-standings">
          <div class="standings-header">
            <span class="lap-title">Position</span>
            <span class="standings-pos mono" id="hud-pos">P1 / 6</span>
          </div>
          <ol class="standings-list mono" id="hud-standings-list"></ol>
        </div>
      </div>

      <div class="hud-top-right">
        <div class="hud-panel minimap-wrap">
          <div class="minimap-label">Torinranta • Cathedral • City Hall</div>
          <canvas id="minimap-canvas" width="210" height="176"></canvas>
          <div class="minimap-tip mono" id="minimap-tip">Click landmark pin to teleport</div>
        </div>
        <div class="hud-panel sun-control mono" title="Live Golden-Hour Sun Elevation">
          <span>SUN</span>
          <input type="range" id="sun-slider" min="1.5" max="24" step="0.5" value="7.5" />
          <span id="sun-val">7.5°</span>
        </div>
        <div class="controls-bar">
          <div class="hud-panel color-dots" id="paint-dots" title="Porsche 911 Factory Paint"></div>
          <button class="hud-btn" id="btn-controller" title="Switch Game Controller (Keyboard / Thrustmaster Ferrari 458 Italia)">Ctrl: Keyboard</button>
          <button class="hud-btn easy-active" id="btn-handling" title="Cycle Handling Mode (V): Easy (Kids) / GT3 Sport / GT3 Track">Mode: Easy (Kids)</button>
          <button class="hud-btn" id="btn-cam" title="Cycle Camera (C)">Cam: Chase</button>
          <button class="hud-btn" id="btn-photo" title="Free-Cam Photo Mode (P)">Photo (P)</button>
          <button class="hud-btn" id="btn-ghost" title="Cycle Ghost (G)">Ghost: 1:00 Pace</button>
          <button class="hud-btn" id="btn-reset" title="Reset to Track (R)">Reset</button>
          <button class="hud-btn" id="btn-menu" title="Back to Main Menu (Esc)">Menu (Esc)</button>
          <button class="hud-btn" id="btn-audio" title="Toggle Sound (M)">Sound: On</button>
        </div>
      </div>

      <div class="hud-panel landmark-banner" id="landmark-banner">
        <div class="landmark-kicker">Oulu Landmark</div>
        <div class="landmark-name" id="landmark-name">Kauppatori</div>
        <div class="landmark-sub" id="landmark-sub">Market Square Waterfront</div>
      </div>

      <div class="hud-panel podium-guide" id="podium-guide"></div>

      <div class="hud-panel photo-banner" id="photo-banner">
        PHOTO MODE • Drag to Look • WASD + Q/E Fly (Shift Fast) • Scroll Zoom • Click Minimap Pin • H Hide HUD • P Exit
      </div>

      <div class="hud-panel turn-callout mono" id="turn-callout"></div>

      <div class="hud-bottom-left hud-panel">
        <div class="controls-kb" id="controls-kb">
          <div><kbd>W</kbd>/<kbd>↑</kbd> Throttle &nbsp; <kbd>S</kbd>/<kbd>↓</kbd> Brake &nbsp; <kbd>A</kbd><kbd>D</kbd> Steer &nbsp; <kbd>Space</kbd> Drift &nbsp; <kbd>F</kbd> Horn</div>
          <div><kbd>V</kbd> Mode &nbsp; <kbd>C</kbd> Cam &nbsp; <kbd>P</kbd> Photo &nbsp; <kbd>G</kbd> Ghost &nbsp; <kbd>R</kbd> Reset &nbsp; <kbd>Esc</kbd> Menu &nbsp; <kbd>M</kbd> Sound &nbsp; <kbd>H</kbd> HUD</div>
        </div>
        <div class="controls-wheel hidden" id="controls-wheel">
          <div class="wheel-telemetry-header">
            <span class="wheel-telemetry-title">THRUSTMASTER 458 ITALIA</span>
            <span class="wheel-status-pill mono" id="hud-wheel-status">WAKE WHEEL</span>
          </div>
          <div class="wheel-bars">
            <div class="wheel-steer-track" title="Steering Wheel Angle (±135°)">
              <div class="wheel-steer-center"></div>
              <div class="wheel-steer-needle" id="wheel-steer-needle"></div>
            </div>
            <div class="wheel-pedal-group mono">
              <span>GAS</span>
              <div class="wheel-pedal-track"><div class="wheel-pedal-fill gas" id="wheel-gas-fill"></div></div>
            </div>
            <div class="wheel-pedal-group mono">
              <span>BRK</span>
              <div class="wheel-pedal-track"><div class="wheel-pedal-fill brk" id="wheel-brake-fill"></div></div>
            </div>
          </div>
          <div><kbd>Wheel</kbd> Steer &nbsp; <kbd>R-Pedal</kbd> Gas &nbsp; <kbd>L-Pedal</kbd> Brake &nbsp; <kbd>A</kbd>/<kbd>B</kbd> Drift &nbsp; <kbd>RB</kbd> Horn</div>
          <div><kbd>Manettino</kbd>/<kbd>X</kbd> Mode &nbsp; <kbd>Y</kbd> Cam &nbsp; <kbd>LB</kbd> Ghost &nbsp; <kbd>Back</kbd> Reset (hold: Menu)</div>
        </div>
      </div>

      <div class="hud-bottom-right hud-panel">
        <canvas id="tach-canvas" width="150" height="112"></canvas>
        <div class="speed-readout">
          <div class="gear-badge mono" id="hud-gear">1</div>
          <div class="speed-num mono" id="hud-speed">0</div>
          <div class="speed-unit">KM/H</div>
        </div>
      </div>

      <div class="countdown-overlay">
        <div class="countdown-text mono" id="hud-countdown"></div>
      </div>

      <div class="ceremony-overlay hidden" id="ceremony-overlay">
        <div class="ceremony-top">
          <div class="ceremony-kicker">Kids Cup • All 5 Levels Won</div>
          <div class="ceremony-title">🏆 Oulu Grand Prix Champion! 🏆</div>
          <div class="ceremony-sub">You beat every rival in Oulu. What a driver!</div>
        </div>
        <div class="ceremony-bottom">
          <div class="hud-panel ceremony-podium" id="ceremony-podium"></div>
          <button class="btn-primary ceremony-btn" id="btn-ceremony-continue">Continue</button>
        </div>
      </div>

      <div class="modal-overlay" id="start-modal">
        <div class="hud-panel start-card">
          <div class="start-badge" id="start-badge">Oulu Route #1 • Golden Hour Sunset</div>
          <h1 class="start-title">Porsche 911 GT3<br />Oulu Street Circuit</h1>
          <p class="start-desc" id="finish-summary">
            Race the golden 1:00.00 Ghost down Rantakatu past Toripolliisi and Kauppahalli with Oulu Theatre
            reflecting over the estuary, climb Pokkitörmä past Oulu Cathedral, and thread past City Hall back to Torinranta.
          </p>
          <button type="button" class="btn-primary finish-package hidden" id="btn-finish-package"></button>
          <button type="button" class="garage-entry" id="btn-garage">
            <span>Oma autotalli</span><span class="garage-entry-count mono hidden" id="garage-count"></span>
          </button>
          <div class="route-stats">
            <div class="stat-tile">
              <div class="stat-label">Circuit Length</div>
              <div class="stat-val mono">2.01 km</div>
            </div>
            <div class="stat-tile">
              <div class="stat-label">Target Lap</div>
              <div class="stat-val mono">1:00.00</div>
            </div>
            <div class="stat-tile">
              <div class="stat-label">Engine</div>
              <div class="stat-val mono">4.0L Flat-6</div>
            </div>
          </div>
          <div class="controller-section">
            <div class="controller-section-label">Game Controller</div>
            <div class="controller-grid" id="controller-grid">
              ${CONTROLLER_OPTIONS.map(
                (opt) => `
                  <button type="button" class="controller-card" data-controller="${opt.type}">
                    <div class="controller-card-top">
                      <span class="controller-card-name">${opt.name}</span>
                      ${
                        opt.type === 'thrustmaster_458'
                          ? '<span class="wheel-status-pill mono" id="modal-wheel-status">Press wheel button</span>'
                          : '<span class="controller-ready-tag mono">Ready</span>'
                      }
                    </div>
                    <div class="controller-card-sub">${opt.subtitle}</div>
                  </button>
                `
              ).join('')}
            </div>
          </div>
          <div class="handling-section" id="mode-section">
            <div class="handling-section-label">Game Mode</div>
            <div class="handling-grid mode-grid">
              <button type="button" class="field-card mode-card active" data-mode="circuit">
                <div class="handling-card-top">
                  <span class="handling-card-name">Street Circuit</span>
                  <span class="handling-card-tag mono">Race</span>
                </div>
                <div class="handling-card-sub">2.01 km through Oulu • Ghost • Rivals</div>
              </button>
              <button type="button" class="field-card mode-card mode-drift-card" data-mode="drift">
                <div class="handling-card-top">
                  <span class="handling-card-name">Drift Academy</span>
                  <span class="handling-card-tag mono">Practice</span>
                </div>
                <div class="handling-card-sub">Harbour pad • Zones • Score &amp; Stars</div>
              </button>
            </div>
          </div>
          <div class="handling-section">
            <div class="handling-section-label">Driving Assist / Handling</div>
            <div class="handling-grid" id="handling-grid">
              <button type="button" class="handling-card active" data-handling="easy">
                <div class="handling-card-top">
                  <span class="handling-card-name">Easy (Kids)</span>
                  <span class="handling-card-tag mono">Recommended</span>
                </div>
                <div class="handling-card-sub">Auto-Brake • Steer Assist • Gentle Pedals</div>
              </button>
              <button type="button" class="handling-card" data-handling="sport">
                <div class="handling-card-top">
                  <span class="handling-card-name">GT3 Sport</span>
                  <span class="handling-card-tag mono">Balanced</span>
                </div>
                <div class="handling-card-sub">Full Speed • Stability Control</div>
              </button>
              <button type="button" class="handling-card" data-handling="track">
                <div class="handling-card-top">
                  <span class="handling-card-name">GT3 Track</span>
                  <span class="handling-card-tag mono">Pro</span>
                </div>
                <div class="handling-card-sub">Raw Grip • Dynamic Drift</div>
              </button>
            </div>
          </div>
          <div id="drift-section-slot"></div>
          <div class="handling-section kids-cup-section" id="kids-cup-section">
            <div class="handling-section-label kids-cup-label">
              <span>Kids Cup • Win to unlock the next level</span>
              <span class="kids-cup-status mono" id="kids-cup-status">Level 1 / 5</span>
            </div>
            <div class="handling-grid kids-grid" id="kids-grid"></div>
          </div>
          <div class="handling-section" id="field-section">
            <div class="handling-section-label">Race Field</div>
            <div class="handling-grid" id="field-grid">
              ${RACE_FIELD_OPTIONS.map(
                (opt) => `
                  <button type="button" class="field-card" data-opponents="${opt.opponents}">
                    <div class="handling-card-top">
                      <span class="handling-card-name">${opt.name}</span>
                      <span class="handling-card-tag mono">${opt.tag}</span>
                    </div>
                    <div class="handling-card-sub">${opt.sub}</div>
                  </button>
                `
              ).join('')}
            </div>
          </div>
          <div class="handling-section conditions-section" id="tod-section">
            <div class="handling-section-label">Time of Day <span class="conditions-lock mono hidden"></span></div>
            <div class="handling-grid tod-grid" id="tod-grid">
              ${TIME_OF_DAY_OPTIONS.map(
                (opt) => `
                  <button type="button" class="field-card tod-card tod-${opt.tod}" data-tod="${opt.tod}">
                    <div class="handling-card-top">
                      <span class="handling-card-name">${opt.name}</span>
                      <span class="handling-card-tag mono">${opt.tag}</span>
                    </div>
                    <div class="handling-card-sub">${opt.sub}</div>
                  </button>
                `
              ).join('')}
            </div>
          </div>
          <div class="handling-section conditions-section" id="weather-section">
            <div class="handling-section-label">Weather <span class="conditions-lock mono hidden"></span></div>
            <div class="handling-grid tod-grid" id="weather-grid">
              ${WEATHER_OPTIONS.map(
                (opt) => `
                  <button type="button" class="field-card weather-card weather-${opt.weather}" data-weather="${opt.weather}">
                    <div class="handling-card-top">
                      <span class="handling-card-name">${opt.name}</span>
                      <span class="handling-card-tag mono">${opt.tag}</span>
                    </div>
                    <div class="handling-card-sub">${opt.sub}</div>
                  </button>
                `
              ).join('')}
            </div>
          </div>
          <div class="start-actions">
            <button class="btn-primary" id="btn-start" disabled>Loading Oulu OSM &amp; 911…</button>
            <span class="loading-note" id="loading-note">Preparing 3D City &amp; 911…</span>
          </div>
        </div>
      </div>
    `;
    this.setupQuietMode();

    this.fpsEl = root.querySelector('#hud-fps')!;
    this.drawsEl = root.querySelector('#hud-draws')!;
    this.lapCountEl = root.querySelector('#hud-lap')!;
    this.lapCurrentEl = root.querySelector('#hud-time')!;
    this.lapBestEl = root.querySelector('#hud-best')!;
    this.lapLastEl = root.querySelector('#hud-last')!;
    this.ghostLabelEl = root.querySelector('#hud-ghost-label')!;
    this.ghostDeltaEl = root.querySelector('#hud-delta')!;
    this.gearEl = root.querySelector('#hud-gear')!;
    this.speedEl = root.querySelector('#hud-speed')!;
    this.tachCtx = (root.querySelector('#tach-canvas') as HTMLCanvasElement).getContext('2d')!;
    this.minimapCanvas = root.querySelector('#minimap-canvas') as HTMLCanvasElement;
    this.minimapCtx = this.minimapCanvas.getContext('2d')!;
    this.minimapTipEl = root.querySelector('#minimap-tip')!;
    this.landmarkBanner = root.querySelector('#landmark-banner')!;
    this.landmarkNameEl = root.querySelector('#landmark-name')!;
    this.landmarkSubEl = root.querySelector('#landmark-sub')!;
    this.podiumGuideEl = root.querySelector('#podium-guide')!;
    this.photoBannerEl = root.querySelector('#photo-banner')!;
    this.turnCalloutEl = root.querySelector('#turn-callout')!;
    this.countdownEl = root.querySelector('#hud-countdown')!;
    this.modalEl = root.querySelector('#start-modal')!;
    this.startBtn = root.querySelector('#btn-start')!;
    this.loadingEl = root.querySelector('#loading-note')!;
    this.finishSummaryEl = root.querySelector('#finish-summary')!;
    this.camBtn = root.querySelector('#btn-cam')!;
    this.photoBtn = root.querySelector('#btn-photo')!;
    this.ghostBtn = root.querySelector('#btn-ghost')!;
    this.handlingBtn = root.querySelector('#btn-handling')!;
    this.controllerBtn = root.querySelector('#btn-controller')!;
    this.audioBtn = root.querySelector('#btn-audio')!;
    this.sunSlider = root.querySelector('#sun-slider')!;
    this.sunValEl = root.querySelector('#sun-val')!;
    this.modalWheelStatusEl = root.querySelector('#modal-wheel-status')!;
    this.controlsKbEl = root.querySelector('#controls-kb')!;
    this.controlsWheelEl = root.querySelector('#controls-wheel')!;
    this.hudWheelStatusEl = root.querySelector('#hud-wheel-status')!;
    this.wheelSteerNeedleEl = root.querySelector('#wheel-steer-needle')!;
    this.wheelGasFillEl = root.querySelector('#wheel-gas-fill')!;
    this.wheelBrakeFillEl = root.querySelector('#wheel-brake-fill')!;
    this.standingsEl = root.querySelector('#hud-standings')!;
    this.standingsPosEl = root.querySelector('#hud-pos')!;
    this.standingsListEl = root.querySelector('#hud-standings-list')!;

    this.kidsSectionEl = root.querySelector('#kids-cup-section')!;
    this.kidsGridEl = root.querySelector('#kids-grid')!;
    this.kidsStatusEl = root.querySelector('#kids-cup-status')!;
    this.fieldSectionEl = root.querySelector('#field-section')!;
    this.ceremonyEl = root.querySelector('#ceremony-overlay')!;
    this.ceremonyPodiumEl = root.querySelector('#ceremony-podium')!;
    this.raceTitleEl = root.querySelector('#hud-race-title')!;
    root.querySelector('#btn-ceremony-continue')!.addEventListener('click', () => {
      this.hideCeremony();
      this.callbacks.onCeremonyContinue();
    });
    this.kidsGridEl.addEventListener('click', (ev) => {
      const card = (ev.target as HTMLElement).closest<HTMLButtonElement>('.kids-card');
      if (!card || card.disabled) return;
      this.setKidsCup(this.callbacks.onSelectKidsLevel(Number(card.dataset.level)));
    });

    this.startBadgeEl = root.querySelector('#start-badge')!;
    this.startTitleEl = root.querySelector('.start-title')!;
    this.startTitleHtml = this.startTitleEl.innerHTML;
    this.startDescHtml = this.finishSummaryEl.innerHTML;
    root.querySelectorAll<HTMLButtonElement>('.mode-card').forEach((card) => {
      const mode = card.dataset.mode as GameMode;
      this.modeCards.set(mode, card);
      card.addEventListener('click', () => this.setGameMode(this.callbacks.onSelectGameMode(mode)));
    });
    this.sunControlEl = root.querySelector('.sun-control')!;
    root.querySelectorAll<HTMLButtonElement>('.tod-card').forEach((card) => {
      const tod = card.dataset.tod as TimeOfDay;
      this.todCards.set(tod, card);
      card.addEventListener('click', () => {
        if (this.conditionsLockedBy !== null) return;
        this.callbacks.onSelectTimeOfDay(tod);
      });
    });
    root.querySelectorAll<HTMLButtonElement>('.weather-card').forEach((card) => {
      const w = card.dataset.weather as Weather;
      this.weatherCards.set(w, card);
      card.addEventListener('click', () => {
        if (this.conditionsLockedBy !== null) return;
        this.callbacks.onSelectWeather(w);
      });
    });

    root.querySelectorAll<HTMLButtonElement>('.field-card[data-opponents]').forEach((card) => {
      const opponents = Number(card.dataset.opponents);
      this.fieldCards.set(opponents, card);
      card.addEventListener('click', () => {
        this.setRaceField(this.callbacks.onSelectRaceField(opponents));
      });
    });

    root.querySelectorAll<HTMLButtonElement>('.controller-card').forEach((card) => {
      const type = card.dataset.controller as ControllerType;
      this.controllerCards.set(type, card);
      card.addEventListener('click', () => {
        this.setControllerStatus(this.callbacks.onSelectController(type));
      });
    });

    root.querySelectorAll<HTMLButtonElement>('.handling-card').forEach((card) => {
      const mode = card.dataset.handling as HandlingMode;
      this.handlingCards.set(mode, card);
      card.addEventListener('click', () => {
        const label = this.callbacks.onSelectHandling(mode);
        this.setHandlingLabel(label, mode);
      });
    });

    // Paint swatches
    const paintWrap = root.querySelector('#paint-dots')!;
    PORSCHE_PAINTS.forEach((p, idx) => {
      const btn = document.createElement('button');
      btn.className = 'color-dot' + (idx === 0 ? ' active' : '');
      btn.style.background = p.hex;
      btn.dataset.hex = p.hex;
      btn.title = p.name;
      btn.addEventListener('click', () => {
        this.callbacks.onSelectPaint(p.hex);
      });
      paintWrap.appendChild(btn);
    });

    // Single click handler avoids double-firing on Race Again
    this.startBtn.addEventListener('click', () => {
      this.modalEl.classList.add('hidden');
      if (this.modalIsRestart) {
        this.callbacks.onRestartRace();
      } else {
        this.callbacks.onStartRace();
      }
    });
    this.controllerBtn.addEventListener('click', () => {
      this.setControllerStatus(this.callbacks.onToggleController());
    });
    this.handlingBtn.addEventListener('click', () => {
      this.setHandlingLabel(this.callbacks.onToggleHandling());
    });
    this.camBtn.addEventListener('click', () => {
      this.camBtn.textContent = `Cam: ${this.callbacks.onCycleCamera()}`;
    });
    this.photoBtn.addEventListener('click', () => {
      this.setPhotoMode(this.callbacks.onTogglePhotoMode());
    });
    this.ghostBtn.addEventListener('click', () => {
      this.setGhostLabel(this.callbacks.onCycleGhost());
    });
    for (const id of ['#btn-garage', '#btn-finish-package']) {
      root.querySelector(id)!.addEventListener('click', () => this.callbacks.onOpenGarage());
    }
    root.querySelector('#btn-reset')!.addEventListener('click', () => this.callbacks.onResetCar());
    root.querySelector('#btn-menu')!.addEventListener('click', (e) => {
      (e.currentTarget as HTMLElement).blur(); // keep Enter / Space for starting the next run
      this.callbacks.onExitToMenu();
    });
    this.audioBtn.addEventListener('click', () => {
      this.setAudioMuted(this.callbacks.onToggleAudio());
    });

    this.sunSlider.addEventListener('input', () => {
      const deg = parseFloat(this.sunSlider.value);
      this.sunValEl.textContent = `${deg.toFixed(1)}°`;
      this.callbacks.onSunElevation(deg);
    });

    // Interactive Minimap Landmark Hover & Teleport
    this.minimapCanvas.addEventListener('mousemove', (ev) => {
      const hit = this.hitTestLandmark(ev);
      this.hoveredLandmark = hit;
      this.minimapTipEl.textContent = hit ? `Click: ${hit.name}` : 'Click landmark pin to teleport';
    });
    this.minimapCanvas.addEventListener('mouseleave', () => {
      this.hoveredLandmark = null;
      this.minimapTipEl.textContent = 'Click landmark pin to teleport';
    });
    this.minimapCanvas.addEventListener('click', (ev) => {
      const hit = this.hitTestLandmark(ev);
      if (hit) {
        this.modalEl.classList.add('hidden');
        this.callbacks.onTeleportLandmark(hit);
      }
    });
  }

  private hitTestLandmark(ev: MouseEvent): LandmarkMeta | null {
    const rect = this.minimapCanvas.getBoundingClientRect();
    const mx = ((ev.clientX - rect.left) / rect.width) * this.minimapCanvas.width;
    const my = ((ev.clientY - rect.top) / rect.height) * this.minimapCanvas.height;
    let best: LandmarkMeta | null = null;
    let bestD = 20;
    for (const item of this.minimapLandmarks) {
      const d = Math.hypot(mx - item.x, my - item.y);
      if (d < bestD) {
        bestD = d;
        best = item.lm;
      }
    }
    return best;
  }

  setReady(): void {
    this.modalIsRestart = false;
    this.startBtn.disabled = false;
    this.startBtn.textContent = this.startLabel();
    this.loadingEl.textContent = this.gameMode === 'drift' ? 'Ready on the harbour drift pad' : 'Ready at Kauppatori grid';
  }

  setHandlingLabel(label: string, mode?: HandlingMode): void {
    const effectiveMode: HandlingMode =
      mode ??
      (label.toLowerCase().includes('easy')
        ? 'easy'
        : label.toLowerCase().includes('track')
        ? 'track'
        : 'sport');

    this.handlingBtn.textContent = `Mode: ${label}`;
    this.handlingBtn.classList.toggle('easy-active', effectiveMode === 'easy');

    this.handlingCards.forEach((card, cardMode) => {
      card.classList.toggle('active', cardMode === effectiveMode);
    });

    // Easy (Kids) races the Kids Cup levels; GT3 modes choose a free race field.
    this.handlingMode = effectiveMode;
    this.refreshModeSections();
    this.refreshStartLabel();
  }

  /** Kids Cup shows for Easy circuit races, Race Field for GT3 circuit races, neither in the Drift Academy. */
  private refreshModeSections(): void {
    const drift = this.gameMode === 'drift';
    this.kidsSectionEl.classList.toggle('hidden', drift || this.handlingMode !== 'easy');
    this.fieldSectionEl.classList.toggle('hidden', drift || this.handlingMode === 'easy');
  }

  /** Switch the start screen between the street circuit and the Drift Academy. */
  setGameMode(mode: GameMode): void {
    this.gameMode = mode;
    const drift = mode === 'drift';
    this.root.classList.toggle('mode-drift', drift);
    this.modeCards.forEach((card, key) => card.classList.toggle('active', key === mode));
    this.refreshModeSections();
    if (!this.startBtn.disabled) this.modalIsRestart = false;
    if (!this.modalIsRestart) {
      this.startTitleEl.innerHTML = drift ? 'Porsche 911 GT3<br />Oulu Drift Academy' : this.startTitleHtml;
      this.finishSummaryEl.innerHTML = drift
        ? 'A gymkhana loop on a harbour pad out over the sea. Slide through five colour-coded drift zones, swing the rear past the glowing clipping posts and chain your slides into a ×5 combo. Driving Assist sets the drift help: Easy = Kids Assist, Sport = Sport Assist, Track = Pro.'
        : this.startDescHtml;
    }
    this.setTimeOfDay(this.timeOfDay);
    if (!this.startBtn.disabled) this.setReady();
  }

  /** Hide the street-race HUD pieces (lap box, standings, minimap, ghost) while a drift session runs. */
  setDriftRunning(running: boolean): void {
    this.root.classList.toggle('drift-running', running);
  }

  getGameMode(): GameMode {
    return this.gameMode;
  }

  /** Mount the Drift Academy options (session type, bests, badges) in the start card. */
  mountDriftSection(el: HTMLElement): void {
    this.root.querySelector('#drift-section-slot')!.appendChild(el);
  }

  setDriftStartLabel(label: string): void {
    this.driftStartLabel = label;
    this.refreshStartLabel();
  }

  /** Back to the start screen (e.g. from the Drift Academy results). */
  showStartMenu(): void {
    this.setFinishPackages(0);
    this.modalIsRestart = false;
    this.setGameMode(this.gameMode);
    this.modalEl.classList.remove('hidden');
  }

  /** Unopened packages on the start screen's garage button. */
  setGaragePackages(count: number): void {
    const el = document.querySelector<HTMLElement>('#garage-count')!;
    el.textContent = `🎁 ${count}`;
    el.classList.toggle('hidden', count < 1);
  }

  /** Offer the packages just won on the finish screen (0 hides the button). */
  setFinishPackages(count: number): void {
    const el = document.querySelector<HTMLElement>('#btn-finish-package')!;
    el.textContent = count > 1 ? `🎁 Avaa paketti (${count})` : '🎁 Avaa paketti';
    el.classList.toggle('hidden', count < 1);
  }

  private refreshStartLabel(): void {
    if (!this.startBtn.disabled && !this.modalIsRestart) this.startBtn.textContent = this.startLabel();
  }

  /** Render the Kids Cup level cards (locks, stars, best results, current selection). */
  setKidsCup(progress: KidsCupProgress): void {
    this.kidsProgress = progress;
    const cards = KIDS_LEVELS.map((lv) => {
      const locked = lv.level > progress.unlocked;
      const best = progress.best[lv.level - 1];
      const won = best === 1;
      const tag = locked
        ? '🔒'
        : won
        ? lv.level === KIDS_LEVELS.length && progress.champion
          ? '🏆'
          : '⭐'
        : best !== null
        ? `Best P${best}`
        : 'New';
      const cls = [
        'field-card',
        'kids-card',
        locked ? 'locked' : '',
        won ? 'won' : '',
        progress.selected === lv.level ? 'active' : '',
      ].join(' ');
      return `<button type="button" class="${cls}" data-level="${lv.level}" ${locked ? 'disabled' : ''} title="${locked ? `Win Level ${lv.level - 1} to unlock` : lv.name}">
          <div class="handling-card-top">
            <span class="handling-card-name">Level ${lv.level}</span>
            <span class="handling-card-tag mono">${tag}</span>
          </div>
          <div class="kids-card-name">${lv.name}</div>
          <div class="kids-card-cond">${kidsConditionsLabel(lv.timeOfDay, lv.weather)}</div>
          <div class="handling-card-sub">${locked ? 'Locked' : lv.sub}</div>
        </button>`;
    });
    cards.push(`<button type="button" class="field-card kids-card practice ${progress.selected === KIDS_PRACTICE ? 'active' : ''}" data-level="${KIDS_PRACTICE}">
        <div class="handling-card-top">
          <span class="handling-card-name">Practice</span>
          <span class="handling-card-tag mono">Solo</span>
        </div>
        <div class="kids-card-name">Free Drive</div>
        <div class="handling-card-sub">Just you &amp; the Ghost</div>
      </button>`);
    this.kidsGridEl.innerHTML = cards.join('');
    const wins = progress.best.filter((b) => b === 1).length;
    this.kidsStatusEl.textContent = progress.champion ? '🏆 Champion' : `⭐ ${wins} / ${KIDS_LEVELS.length}`;
    this.refreshStartLabel();
  }

  /** Title over the lap timer (Kids Cup level name in career races). */
  setRaceTitle(title: string): void {
    this.raceTitleEl.textContent = title;
  }

  /** Award ceremony overlay: champion banner + podium names. */
  showCeremony(podium: PodiumEntry[]): void {
    const places = ['🥇', '🥈', '🥉'];
    this.ceremonyPodiumEl.innerHTML = podium
      .slice(0, 3)
      .map(
        (p, i) =>
          `<div class="ceremony-row place-${i + 1}"><span class="ceremony-medal">${places[i]}</span><span class="standings-swatch" style="background:${p.color}"></span><span class="ceremony-name">${p.name}</span><span class="ceremony-time mono">${p.time}</span></div>`
      )
      .join('');
    this.modalEl.classList.add('hidden');
    this.ceremonyEl.classList.remove('hidden');
    this.root.classList.add('ceremony-active');
  }

  hideCeremony(): void {
    this.ceremonyEl.classList.add('hidden');
    this.root.classList.remove('ceremony-active');
  }

  setControllerStatus(status: ControllerStatus): void {
    const typeChanged = this.lastControllerType !== status.type;
    const connChanged = this.lastWheelConnected !== status.wheelConnected;

    if (typeChanged || connChanged) {
      this.lastControllerType = status.type;
      this.lastWheelConnected = status.wheelConnected;

      const isWheel = status.type === 'thrustmaster_458';
      this.controllerBtn.textContent = `Ctrl: ${status.shortLabel}`;
      this.controllerBtn.classList.toggle('wheel-active', isWheel);
      this.controllerBtn.classList.toggle('wheel-ready', isWheel && status.wheelConnected);

      this.controllerCards.forEach((card, type) => {
        card.classList.toggle('active', type === status.type);
      });

      this.controlsKbEl.classList.toggle('hidden', isWheel);
      this.controlsWheelEl.classList.toggle('hidden', !isWheel);

      this.modalWheelStatusEl.textContent = status.wheelConnected ? 'Connected' : 'Press wheel button';
      this.modalWheelStatusEl.classList.toggle('connected', status.wheelConnected);

      this.hudWheelStatusEl.textContent = status.wheelConnected ? 'CONNECTED' : 'WAKE WHEEL';
      this.hudWheelStatusEl.classList.toggle('connected', status.wheelConnected);
    }

    if (status.type === 'thrustmaster_458') {
      // rawSteer: +1 left (0%) .. -1 right (100%)
      const needlePct = 50 - status.rawSteer * 48;
      this.wheelSteerNeedleEl.style.left = `${needlePct.toFixed(1)}%`;
      this.wheelGasFillEl.style.width = `${(status.rawThrottle * 100).toFixed(1)}%`;
      this.wheelBrakeFillEl.style.width = `${(status.rawBrake * 100).toFixed(1)}%`;
    }
  }

  setCameraLabel(label: string): void {
    this.camBtn.textContent = `Cam: ${label}`;
  }

  setPhotoMode(active: boolean): void {
    this.photoBtn.classList.toggle('active', active);
    this.photoBtn.textContent = active ? 'Exit Photo (P)' : 'Photo (P)';
    this.photoBannerEl.classList.toggle('visible', active);
  }

  setGhostLabel(label: string): void {
    this.ghostBtn.textContent = `Ghost: ${label}`;
    this.ghostLabelEl.textContent = label === 'Off' ? 'GHOST OFF' : label === 'Best Lap' ? 'BEST GHOST' : 'PACE 1:00.00';
  }

  setAudioMuted(muted: boolean): void {
    this.audioBtn.textContent = muted ? 'Sound: Off' : 'Sound: On';
  }

  /** Mark the factory colour in use (none when the car wears a garage paint). */
  setActivePaint(hex: string): void {
    document.querySelectorAll<HTMLElement>('#paint-dots .color-dot').forEach((d) => {
      d.classList.toggle('active', d.dataset.hex === hex);
    });
  }

  setSunSliderDeg(deg: number): void {
    this.sunSlider.value = `${deg}`;
    this.sunValEl.textContent = `${deg.toFixed(1)}°`;
  }

  /** While driving, the buttons and key hints fade away until the mouse moves. */
  private setupQuietMode(): void {
    let timer = 0;
    const wake = () => {
      this.root.classList.remove('hud-quiet');
      window.clearTimeout(timer);
      timer = window.setTimeout(() => this.root.classList.add('hud-quiet'), 6000);
    };
    window.addEventListener('pointermove', wake);
    window.addEventListener('pointerdown', wake);
    wake();
  }

  setHudHidden(hidden: boolean, clean = false): boolean {
    this.hudHidden = hidden;
    this.root.classList.toggle('hud-hidden', this.hudHidden);
    this.root.classList.toggle('hud-clean', this.hudHidden && clean);
    return this.hudHidden;
  }

  toggleHudHidden(): boolean {
    return this.setHudHidden(!this.hudHidden, false);
  }

  private startLabel(): string {
    if (this.gameMode === 'drift') return this.driftStartLabel;
    if (this.handlingMode === 'easy' && this.kidsProgress) {
      const sel = this.kidsProgress.selected;
      if (sel === KIDS_PRACTICE) return 'Start Practice';
      return `Start Level ${sel} • ${getKidsLevel(sel).name}`;
    }
    const base = this.timeOfDay === 'night' ? 'Start Night Race' : 'Start Golden-Hour Race';
    return this.weather === 'winter' ? `${base} • Snow` : base;
  }

  /**
   * Show the conditions on screen. When a Kids Cup level sets them (`lockedByLevel`), the Time of
   * Day / Weather cards show the level's choice and cannot be changed until Practice or another mode.
   */
  setConditions(sceneTod: TimeOfDay, sceneWeather: Weather, lockedByLevel: number | null): void {
    this.weather = sceneWeather;
    this.conditionsLockedBy = lockedByLevel;
    this.weatherCards.forEach((card, key) => card.classList.toggle('active', key === sceneWeather));
    this.root.querySelectorAll<HTMLElement>('.conditions-section').forEach((sec) => {
      sec.classList.toggle('locked-by-level', lockedByLevel !== null);
      const note = sec.querySelector<HTMLElement>('.conditions-lock');
      if (note) {
        note.textContent = lockedByLevel !== null ? `Set by Level ${lockedByLevel}` : '';
        note.classList.toggle('hidden', lockedByLevel === null);
      }
    });
    this.root.classList.toggle('winter', sceneWeather === 'winter');
    this.setTimeOfDay(sceneTod);
    if (sceneWeather === 'winter') {
      this.startBadgeEl.textContent =
        sceneTod === 'night' ? 'Oulu Route #1 • Snowy Winter Night' : 'Oulu Route #1 • Winter Sunset on the Ice';
    }
  }

  /** Highlight the chosen time of day, retitle the start screen and hide the sun slider at night. */
  setTimeOfDay(tod: TimeOfDay): void {
    this.timeOfDay = tod;
    this.todCards.forEach((card, key) => card.classList.toggle('active', key === tod));
    this.startBadgeEl.textContent =
      this.gameMode === 'drift'
        ? tod === 'night'
          ? 'Harbour Drift Pad • Night Under the Floodlights'
          : 'Harbour Drift Pad • Golden Hour Sunset'
        : tod === 'night'
        ? 'Oulu Route #1 • Night Race Under the Lamps'
        : 'Oulu Route #1 • Golden Hour Sunset';
    this.sunControlEl.classList.toggle('hidden', tod === 'night');
    this.refreshStartLabel();
  }

  setRaceField(opponents: number): void {
    this.fieldCards.forEach((card, count) => card.classList.toggle('active', count === opponents));
  }

  /** Show / hide the live position tower (hidden in Time Trial). */
  setStandingsVisible(visible: boolean): void {
    this.standingsEl.classList.toggle('hidden', !visible);
    if (!visible) this.lastStandingsKey = '';
  }

  private formatGap(gap: number | null): string {
    if (gap === null) return '';
    if (Math.abs(gap) < 0.05) return '±0.0';
    return `${gap > 0 ? '+' : '-'}${Math.abs(gap).toFixed(1)}`;
  }

  private renderStandings(rows: StandingRow[]): void {
    const player = rows.find((r) => r.isPlayer);
    this.standingsPosEl.textContent = player ? `P${player.position} / ${rows.length}` : `${rows.length} CARS`;
    const key = rows
      .map((r) => `${r.id}:${r.finished ? 'F' : ''}:${this.formatGap(r.isPlayer ? null : r.gapToPlayer)}`)
      .join('|');
    if (key === this.lastStandingsKey) return;
    this.lastStandingsKey = key;
    this.standingsListEl.innerHTML = rows
      .map((r) => {
        const right = r.finished ? '🏁' : r.isPlayer ? '' : this.formatGap(r.gapToPlayer);
        const cls = ['standings-row', r.isPlayer ? 'is-player' : '', r.finished ? 'is-finished' : ''].join(' ');
        return `<li class="${cls}"><span class="standings-p">${r.position}</span><span class="standings-swatch" style="background:${r.color}"></span><span class="standings-name">${r.name}</span><span class="standings-gap">${right}</span></li>`;
      })
      .join('');
  }

  /** Finish screen for a race with opponents: player's result + classification. */
  showRaceFinishModal(rows: StandingRow[], bestLap: number | null, totalLaps: number, kids: KidsFinishInfo | null = null): void {
    const bestStr = bestLap !== null ? this.formatTime(bestLap) : '--:--.--';
    const player = rows.find((r) => r.isPlayer);
    const pos = player?.position ?? 0;
    const headline =
      pos === 1
        ? '🏆 Victory at Kauppatori!'
        : pos === 2
        ? '🥈 Second place — so close!'
        : pos === 3
        ? '🥉 On the podium!'
        : `Finished P${pos} of ${rows.length}.`;
    const classification = rows
      .map((r) => {
        const result = r.finished && r.finishTime !== null
          ? r.position === 1
            ? this.formatTime(r.finishTime)
            : r.gapToLeader !== null
            ? `+${r.gapToLeader.toFixed(2)}s`
            : this.formatTime(r.finishTime)
          : 'Running';
        return `<li class="${r.isPlayer ? 'is-player' : ''}"><span class="standings-p">${r.position}</span><span class="standings-swatch" style="background:${r.color}"></span><span class="standings-name">${r.name}</span><span class="standings-gap">${result}</span></li>`;
      })
      .join('');
    let kidsLine = '';
    let button = 'Race Again';
    if (kids) {
      const lv = getKidsLevel(kids.level);
      const o = kids.outcome;
      if (o.won && o.becameChampion) {
        kidsLine = `<span class="kids-result win">🏆 Level ${lv.level} won — you are the Kids Cup Champion!</span>`;
        button = 'Play Level 5 Again';
      } else if (o.won) {
        const next = getKidsLevel(o.nextLevel);
        kidsLine = `<span class="kids-result win">⭐ Level ${lv.level} cleared!${
          o.unlockedLevel ? ` Level ${next.level} unlocked: ${next.name}.` : ''
        }</span>`;
        button = `Next: Level ${next.level} ▶`;
      } else {
        kidsLine = `<span class="kids-result">Win the race (P1) to unlock ${
          lv.level < KIDS_LEVELS.length ? `Level ${lv.level + 1}` : 'the award ceremony'
        }. You can do it!</span>`;
        button = `Try Level ${lv.level} Again`;
      }
    }
    this.finishSummaryEl.innerHTML = `<strong class="finish-headline">${headline}</strong> ${totalLaps} laps through Oulu. Best lap: ${bestStr}.${kidsLine}<ol class="finish-classification mono">${classification}</ol>`;
    this.modalIsRestart = true;
    this.startBtn.textContent = button;
    this.modalEl.classList.remove('hidden');
  }

  showFinishModal(bestLap: number | null, totalLaps: number): void {
    const bestStr = bestLap !== null ? this.formatTime(bestLap) : '--:--.--';
    this.finishSummaryEl.textContent = `Chequered flag at Kauppatori! Completed ${totalLaps} laps through Oulu. Best lap: ${bestStr}.`;
    this.modalIsRestart = true;
    this.startBtn.textContent = 'Race Again';
    this.modalEl.classList.remove('hidden');
  }

  hideModal(): void {
    this.modalEl.classList.add('hidden');
  }

  initMinimap(meta: TrackMeta): void {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const pt of meta.points) {
      minX = Math.min(minX, pt.pos[0]);
      maxX = Math.max(maxX, pt.pos[0]);
      minZ = Math.min(minZ, pt.pos[2]);
      maxZ = Math.max(maxZ, pt.pos[2]);
    }
    const pad = 65;
    this.trackMinX = minX - pad;
    this.trackMaxX = maxX + pad;
    this.trackMinZ = minZ - pad;
    this.trackMaxZ = maxZ + pad;

    this.minimapPoints = meta.points.map((pt) => this.worldToMap(pt.pos[0], pt.pos[2]));
    this.minimapLandmarks = meta.landmarks.map((lm) => ({
      ...this.worldToMap(lm.pos[0], lm.pos[2]),
      lm,
    }));
  }

  private worldToMap(wx: number, wz: number): { x: number; y: number } {
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    const spanX = this.trackMaxX - this.trackMinX;
    const spanZ = this.trackMaxZ - this.trackMinZ;
    const scale = Math.min((w - 24) / spanX, (h - 24) / spanZ);
    const ox = (w - spanX * scale) * 0.5;
    const oy = (h - spanZ * scale) * 0.5;
    return {
      x: ox + (wx - this.trackMinX) * scale,
      y: oy + (wz - this.trackMinZ) * scale,
    };
  }

  showLandmark(lm: LandmarkMeta): void {
    this.landmarkNameEl.textContent = lm.name;
    this.landmarkSubEl.textContent = lm.sub;
    this.landmarkBanner.classList.add('visible');
    this.landmarkHideTimer = 3.2;
  }

  /** Kids Cup champion's drive to the podium: guide text, or null to hide it. */
  setPodiumGuide(text: string | null): void {
    if (text === null) {
      this.podiumGuideEl.classList.remove('visible');
      return;
    }
    this.podiumGuideEl.textContent = text;
    this.podiumGuideEl.classList.add('visible');
  }

  update(params: {
    dt: number;
    fps: number;
    drawCalls: number;
    speedKmh: number;
    rpm: number;
    gear: number;
    lap: number;
    totalLaps: number;
    lapTime: number;
    bestLap: number | null;
    lastLap: number | null;
    ghostDeltaSec: number | null;
    carX: number;
    carZ: number;
    carYaw: number;
    aheadCurvature: number;
    upcomingCorner?: UpcomingCorner;
    countdownLabel: string;
    controller?: ControllerStatus;
    standings?: StandingRow[] | null;
    opponentDots?: MinimapCarDot[];
  }): void {
    if (params.standings) {
      this.standingsTimer -= params.dt;
      if (this.standingsTimer <= 0) {
        this.standingsTimer = 0.2;
        this.renderStandings(params.standings);
      }
    }
    if (params.controller) {
      this.setControllerStatus(params.controller);
    }
    this.fpsEl.textContent = `${Math.round(params.fps)}`;
    this.fpsEl.style.color = params.fps >= 30 ? '#7ee787' : '#ff6b6b';
    this.drawsEl.textContent = `${params.drawCalls}`;

    this.lapCountEl.textContent = `LAP ${params.lap} / ${params.totalLaps}`;
    this.lapCurrentEl.textContent = this.formatTime(params.lapTime);
    this.lapBestEl.textContent = params.bestLap !== null ? this.formatTime(params.bestLap) : '--:--.--';
    this.lapLastEl.textContent = params.lastLap !== null ? this.formatTime(params.lastLap) : '--:--.--';

    if (params.ghostDeltaSec !== null) {
      const sign = params.ghostDeltaSec <= 0 ? '-' : '+';
      this.ghostDeltaEl.textContent = `${sign}${Math.abs(params.ghostDeltaSec).toFixed(2)}s`;
      this.ghostDeltaEl.className = params.ghostDeltaSec <= 0 ? 'delta-ahead' : 'delta-behind';
    } else {
      this.ghostDeltaEl.textContent = '--';
      this.ghostDeltaEl.className = '';
    }

    this.gearEl.textContent = params.gear === 0 ? 'R' : `${params.gear}`;
    this.speedEl.textContent = `${Math.round(params.speedKmh)}`;
    this.countdownEl.textContent = params.countdownLabel;

    if (this.landmarkHideTimer > 0) {
      this.landmarkHideTimer -= params.dt;
      if (this.landmarkHideTimer <= 0) {
        this.landmarkBanner.classList.remove('visible');
      }
    }

    // Speed-aware braking & corner callouts well ahead of R=16m 90-deg turns
    const corner = params.upcomingCorner;
    if (corner && corner.severity !== 'none' && params.speedKmh > 55) {
      const vMs = params.speedKmh / 3.6;
      const vSafeMs = corner.recommendedSpeedKmh / 3.6;
      const overspeedKmh = params.speedKmh - corner.recommendedSpeedKmh;
      // Conservative 21 m/s^2 braking + 0.45s reaction buffer
      const brakeDist =
        vMs > vSafeMs ? (vMs * vMs - vSafeMs * vSafeMs) / (2 * 21.0) + vMs * 0.45 : 0;
      const warnWindow = Math.max(95, brakeDist + 55);
      const isLeft = corner.curvature > 0;
      const dirArrow = isLeft ? '◀' : '▶';
      const dirWord = isLeft ? 'LEFT' : 'RIGHT';
      const turnType = corner.severity === 'sharp' ? '90°' : 'TURN';

      if (overspeedKmh > 12 && corner.distanceM <= brakeDist + 14) {
        this.turnCalloutEl.textContent = isLeft
          ? `${dirArrow} BRAKE! SHARP ${dirWord} ${turnType} • ${corner.recommendedSpeedKmh} KM/H`
          : `BRAKE! SHARP ${dirWord} ${turnType} ${dirArrow} • ${corner.recommendedSpeedKmh} KM/H`;
        this.turnCalloutEl.classList.add('visible', 'urgent');
        this.turnCalloutEl.classList.remove('caution');
      } else if (overspeedKmh > 8 && corner.distanceM <= warnWindow) {
        const distRounded = Math.max(10, Math.round(corner.distanceM / 5) * 5);
        this.turnCalloutEl.textContent = isLeft
          ? `${dirArrow} ${corner.severity === 'sharp' ? 'SHARP ' : ''}${dirWord} IN ${distRounded}M`
          : `${corner.severity === 'sharp' ? 'SHARP ' : ''}${dirWord} IN ${distRounded}M ${dirArrow}`;
        this.turnCalloutEl.classList.add('visible', 'caution');
        this.turnCalloutEl.classList.remove('urgent');
      } else {
        this.turnCalloutEl.classList.remove('visible', 'urgent', 'caution');
      }
    } else {
      this.turnCalloutEl.classList.remove('visible', 'urgent', 'caution');
    }

    this.drawTach(params.rpm);
    this.drawMinimap(params.carX, params.carZ, params.carYaw, params.opponentDots);
  }

  private drawTach(rpm: number): void {
    const ctx = this.tachCtx;
    const w = 150;
    const h = 112;
    ctx.clearRect(0, 0, w, h);

    const cx = 75;
    const cy = 74;
    const r = 52;
    const startA = Math.PI * 0.8;
    const endA = Math.PI * 2.2;
    const norm = Math.max(0, Math.min(1, rpm / 9000));

    ctx.lineWidth = 10;
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, startA, endA);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255, 78, 66, 0.38)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, startA + (endA - startA) * 0.84, endA);
    ctx.stroke();

    const grad = ctx.createLinearGradient(18, 20, 132, 90);
    grad.addColorStop(0, '#ffae42');
    grad.addColorStop(0.75, '#ff683b');
    grad.addColorStop(1, '#ff2e2e');
    ctx.strokeStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, r, startA, startA + (endA - startA) * norm);
    ctx.stroke();

    ctx.fillStyle = '#fff4e2';
    ctx.font = '700 18px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(rpm / 100) * 100}`, cx, cy + 4);
    ctx.fillStyle = '#aeb6c7';
    ctx.font = '600 9px Inter, sans-serif';
    ctx.fillText('RPM', cx, cy + 18);
  }

  private drawMinimap(carX: number, carZ: number, carYaw: number, opponents?: MinimapCarDot[]): void {
    const ctx = this.minimapCtx;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    ctx.clearRect(0, 0, w, h);

    if (this.minimapPoints.length === 0) return;

    ctx.lineWidth = 6;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(255, 224, 178, 0.25)';
    ctx.beginPath();
    this.minimapPoints.forEach((p, i) => {
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.closePath();
    ctx.stroke();

    ctx.lineWidth = 2.4;
    ctx.strokeStyle = '#ffae42';
    ctx.stroke();

    const sf = this.minimapPoints[0];
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(sf.x - 4, sf.y - 4, 8, 8);

    // Interactive Landmark Pins
    for (const item of this.minimapLandmarks) {
      const hovered = this.hoveredLandmark?.name === item.lm.name;
      ctx.fillStyle = hovered ? '#5ce1e6' : '#ffd27d';
      ctx.strokeStyle = '#0d111a';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(item.x, item.y, hovered ? 5.5 : 4.0, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Opponents in their paint colours (drawn under the player arrow)
    if (opponents) {
      for (const dot of opponents) {
        const op = this.worldToMap(dot.x, dot.z);
        ctx.fillStyle = dot.color;
        ctx.strokeStyle = '#0d111a';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(op.x, op.y, 4.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    const cp = this.worldToMap(carX, carZ);
    ctx.save();
    ctx.translate(cp.x, cp.y);
    const angle = Math.atan2(-Math.sin(carYaw), -Math.cos(carYaw));
    ctx.rotate(-angle);
    ctx.fillStyle = '#ff3b30';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, -7);
    ctx.lineTo(5, 5);
    ctx.lineTo(0, 2);
    ctx.lineTo(-5, 5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  private formatTime(sec: number): string {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    const whole = Math.floor(rem);
    const cs = Math.floor((rem - whole) * 100);
    return `${mins}:${whole.toString().padStart(2, '0')}.${cs.toString().padStart(2, '0')}`;
  }
}
