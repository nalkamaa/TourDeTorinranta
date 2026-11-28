import { resolveCarContacts } from '../../src/game/CarContacts';
import { OPPONENT_ROSTER } from '../../src/game/OpponentCars';
import { CarInput, HandlingMode, PorschePhysics } from '../../src/game/PorschePhysics';
import { AIDriver, DriverPersonality, TrafficCar, buildRacingLine, handlingPaceScale } from '../../src/game/RaceAI';
import { RaceDirector, buildGrid } from '../../src/game/RaceDirector';
import { TrackMeta, TrackSpline } from '../../src/game/TrackSpline';
import { KidsLevel, kidsOpponentPace } from '../../src/game/KidsCup';
import { weatherGrip } from '../../src/game/Weather';
import ouluTrackMeta from '../../public/track_meta.json';

export const IDLE: CarInput = { throttle: 0, brake: 0, steer: 0, handbrake: false };

/** The real 2.01 km Oulu Street Circuit exported from Blender. */
export function loadOuluTrack(): TrackSpline {
  return new TrackSpline(ouluTrackMeta as unknown as TrackMeta);
}

export interface SimCar {
  id: string;
  physics: PorschePhysics;
  driver: AIDriver;
  recoveries: number;
}

export interface RaceOptions {
  /** Race a Kids Cup level (Easy mode): rival count, pace, rubber-band and top speed from the level. */
  kidsLevel?: KidsLevel;
  /** Override the player's controls (e.g. a kid who keeps the throttle floored). */
  playerInput?: (aiInput: CarInput, car: PorschePhysics) => CarInput;
  /** Road grip for every car (defaults to the Kids level's weather, else dry). */
  surfaceGrip?: number;
}

export interface RaceResult {
  director: RaceDirector;
  cars: SimCar[];
  contacts: number;
  hardContacts: number;
  elapsed: number;
}

/**
 * Headless full race mirroring main.ts: N AI opponents from the roster + a "player" car driven by
 * an AIDriver autopilot, all on PorschePhysics, with car-to-car contacts and race timing.
 */
export function simulateRace(
  track: TrackSpline,
  mode: HandlingMode,
  opponents: number,
  playerPersonality: DriverPersonality = { skill: 0.95, laneBias: 0, aggression: 0.7, seed: 7 },
  maxSeconds = 320,
  dt = 1 / 60,
  options: RaceOptions = {}
): RaceResult {
  const kids = options.kidsLevel;
  if (kids) {
    mode = 'easy';
    opponents = kids.opponents;
  }
  const grip = options.surfaceGrip ?? (kids ? weatherGrip(kids.weather) : 1);
  const line = buildRacingLine(track);
  const grid = buildGrid(opponents + 1);
  const defs = [
    ...OPPONENT_ROSTER.slice(0, opponents).map((p, i) => ({ id: p.id, personality: p.personality, slot: grid[i] })),
    { id: 'player', personality: playerPersonality, slot: grid[opponents] },
  ];
  const cars: SimCar[] = defs.map((d) => {
    const physics = new PorschePhysics(track);
    physics.setHandlingMode(mode);
    if (kids) physics.easyTopSpeedMs = kids.topSpeedMs;
    physics.surfaceGrip = grip;
    physics.resetToGrid(d.slot.backM, d.slot.lateralM);
    physics.step(0, IDLE, false);
    const driver = new AIDriver(d.id, track, physics, d.personality, line);
    driver.paceScale = d.id === 'player' ? 1 : kids ? kids.pace : handlingPaceScale(mode);
    driver.reset();
    return { id: d.id, physics, driver, recoveries: 0 };
  });

  const director = new RaceDirector(
    defs.map((d) => ({ id: d.id, name: d.id, color: '#ffffff', isPlayer: d.id === 'player' })),
    track.totalLength,
    3
  );
  const initial: Record<string, number> = {};
  for (const c of cars) initial[c.id] = c.physics.trackSample.s;
  director.reset(initial);

  let contacts = 0;
  let hardContacts = 0;
  let t = 0;
  while (t < maxSeconds) {
    const traffic: TrafficCar[] = cars.map((c) => ({
      id: c.id,
      s: c.physics.trackSample.s,
      lateral: c.physics.trackSample.lateralOffset,
      speedMs: Math.hypot(c.physics.velocity.x, c.physics.velocity.z),
    }));
    for (const c of cars) {
      if (kids && c.id !== 'player') {
        c.driver.paceScale = kidsOpponentPace(kids, director.getProgress(c.id) - director.getProgress('player'));
      }
      let input = c.driver.computeInput(dt, traffic, director.raceTime);
      if (c.id === 'player' && options.playerInput) input = options.playerInput(input, c.physics);
      if (c.driver.debug.mode === 'recover') c.recoveries++;
      c.physics.step(dt, input, true);
    }
    const events = resolveCarContacts(cars.map((c) => c.physics));
    contacts += events.length;
    hardContacts += events.filter((e) => e.closingSpeed > 4).length;

    const sById: Record<string, number> = {};
    for (const c of cars) sById[c.id] = c.physics.trackSample.s;
    director.update(dt, sById, true);
    t += dt;
    if (!director.isFinished('player') && director.getProgress('player') >= director.raceDistance) {
      director.markFinished('player');
    }
    if (cars.every((c) => director.isFinished(c.id))) break;
  }
  return { director, cars, contacts, hardContacts, elapsed: t };
}
