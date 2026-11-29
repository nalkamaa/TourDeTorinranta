import * as THREE from 'three';
import { EASY_TOP_SPEED_MS } from './PorschePhysics';
import type { TimeOfDay } from './NightLighting';
import type { Weather } from './Weather';

/**
 * Kids Cup: a five-level career for Easy (Kids) mode. Every level brings faster rivals that
 * corner harder and wait less for the player. Winning a level (P1) unlocks the next one; winning
 * level 5 earns the award ceremony. Player assists stay on; only the top speed rises a little.
 */
export interface KidsLevel {
  level: number; // 1..5
  name: string;
  sub: string;
  /** Number of AI rivals on the grid (player starts last). */
  opponents: number;
  /** Fraction of the theoretical Easy speed profile the rivals target (times their roster skill). */
  pace: number;
  /** Max slow-down (fraction) for a rival that is far ahead of the player (rubber-band). */
  waitMax: number;
  /** Max speed-up (fraction) for a rival that is far behind the player. */
  pushMax: number;
  /** Gap (m) over which the rubber-band reaches full strength. */
  bandM: number;
  /** Easy top speed (m/s) for every car in this level. */
  topSpeedMs: number;
  /** Light for the race: levels alternate golden-hour day and night. */
  timeOfDay: TimeOfDay;
  /** Road conditions: the last levels are raced on slippery winter snow. */
  weather: Weather;
  /** Drive the circuit the other way round (start/finish stays the same). */
  reversed: boolean;
}

export const KIDS_LEVELS: KidsLevel[] = [
  {
    level: 1,
    name: 'Torinranta Rookie',
    sub: '3 rivals • Gentle',
    opponents: 3,
    pace: 0.90,
    waitMax: 0.06,
    pushMax: 0.03,
    bandM: 2500,
    topSpeedMs: EASY_TOP_SPEED_MS,
    timeOfDay: 'golden',
    weather: 'dry',
    reversed: false,
  },
  {
    level: 2,
    name: 'Kauppahalli Cup',
    sub: '5 rivals • Night race',
    opponents: 5,
    pace: 0.97,
    waitMax: 0.04,
    pushMax: 0.03,
    bandM: 2500,
    topSpeedMs: 41.5,
    timeOfDay: 'night',
    weather: 'dry',
    reversed: false,
  },
  {
    level: 3,
    name: 'Cathedral Challenge',
    sub: '5 rivals • Brave corners',
    opponents: 5,
    pace: 1.02,
    waitMax: 0.025,
    pushMax: 0.025,
    bandM: 3000,
    topSpeedMs: 42.5,
    timeOfDay: 'golden',
    weather: 'dry',
    reversed: false,
  },
  {
    level: 4,
    name: 'City Hall Trophy',
    sub: '5 rivals • Snowy night',
    opponents: 5,
    pace: 1.08,
    waitMax: 0.01,
    pushMax: 0.02,
    bandM: 3500,
    topSpeedMs: 43.5,
    timeOfDay: 'night',
    weather: 'winter',
    reversed: true,
  },
  {
    level: 5,
    name: 'Oulu Grand Prix',
    sub: '5 rivals • Winter champions',
    opponents: 5,
    pace: 1.10,
    waitMax: 0.0,
    pushMax: 0.015,
    bandM: 4000,
    topSpeedMs: 44.5,
    timeOfDay: 'golden',
    weather: 'winter',
    reversed: false,
  },
];

export const KIDS_LEVEL_COUNT = KIDS_LEVELS.length;
/** `selected` value for free practice: solo laps with the ghost, no rivals, nothing recorded. */
export const KIDS_PRACTICE = 0;

export function getKidsLevel(level: number): KidsLevel {
  const idx = THREE.MathUtils.clamp(Math.round(level), 1, KIDS_LEVEL_COUNT) - 1;
  return KIDS_LEVELS[idx];
}

/**
 * Rival pace multiplier for a level given the rival's lead over the player in metres
 * (+ = rival ahead). Rivals ahead ease off a little, rivals behind push a little.
 */
export function kidsOpponentPace(level: KidsLevel, leadM: number): number {
  const band = THREE.MathUtils.clamp(-leadM / level.bandM, -level.waitMax, level.pushMax);
  return level.pace * (1 + band);
}

// --- Progress -------------------------------------------------------------------------

export interface KidsCupProgress {
  /** Highest level the player may race (1..5). */
  unlocked: number;
  /** Level chosen on the start screen (1..5), or 0 for free practice (solo, no rivals). */
  selected: number;
  /** Best finishing position per level (index 0 = level 1), null if not raced. */
  best: Array<number | null>;
  /** True once level 5 has been won. */
  champion: boolean;
}

export const KIDS_CUP_STORAGE_KEY = 'oulu_kids_cup';

export function freshKidsProgress(): KidsCupProgress {
  return { unlocked: 1, selected: 1, best: new Array(KIDS_LEVEL_COUNT).fill(null), champion: false };
}

/** Parse saved progress, falling back to a fresh career on anything malformed. */
export function parseKidsProgress(raw: string | null): KidsCupProgress {
  const fresh = freshKidsProgress();
  if (!raw) return fresh;
  try {
    const data = JSON.parse(raw) as Partial<KidsCupProgress>;
    const clampLevel = (v: unknown, fallback: number) =>
      typeof v === 'number' && Number.isFinite(v) ? THREE.MathUtils.clamp(Math.round(v), 1, KIDS_LEVEL_COUNT) : fallback;
    const unlocked = clampLevel(data.unlocked, 1);
    const best = fresh.best.map((_, i) => {
      const v = Array.isArray(data.best) ? data.best[i] : null;
      return typeof v === 'number' && v >= 1 ? Math.round(v) : null;
    });
    const selected = data.selected === KIDS_PRACTICE ? KIDS_PRACTICE : Math.min(clampLevel(data.selected, unlocked), unlocked);
    return {
      unlocked,
      selected,
      best,
      champion: data.champion === true,
    };
  } catch {
    return fresh;
  }
}

export function serializeKidsProgress(p: KidsCupProgress): string {
  return JSON.stringify(p);
}

export interface KidsRaceOutcome {
  progress: KidsCupProgress;
  won: boolean;
  /** Level newly unlocked by this result, or null. */
  unlockedLevel: number | null;
  /** True when this result won level 5 (show the award ceremony). */
  becameChampion: boolean;
  /** Level to race next (the unlocked one after a win, otherwise the same). */
  nextLevel: number;
}

/** Apply a finished race to the career. Returns a new progress object (input is not mutated). */
export function recordKidsResult(prev: KidsCupProgress, level: number, position: number): KidsRaceOutcome {
  const lv = getKidsLevel(level).level;
  const progress: KidsCupProgress = { ...prev, best: [...prev.best] };
  const oldBest = progress.best[lv - 1];
  if (position >= 1 && (oldBest === null || position < oldBest)) progress.best[lv - 1] = position;

  const won = position === 1;
  let unlockedLevel: number | null = null;
  let becameChampion = false;
  let nextLevel = lv;
  if (won) {
    if (lv < KIDS_LEVEL_COUNT) {
      nextLevel = lv + 1;
      if (progress.unlocked < nextLevel) {
        progress.unlocked = nextLevel;
        unlockedLevel = nextLevel;
      }
    } else {
      becameChampion = true;
      progress.champion = true;
    }
  }
  progress.selected = Math.min(nextLevel, progress.unlocked);
  return { progress, won, unlockedLevel, becameChampion, nextLevel: progress.selected };
}

/** Select a level (or 0 = practice) on the start screen; locked levels are refused (selection unchanged). */
export function selectKidsLevel(prev: KidsCupProgress, level: number): KidsCupProgress {
  if (level === KIDS_PRACTICE) return { ...prev, selected: KIDS_PRACTICE };
  const lv = getKidsLevel(level).level;
  if (lv > prev.unlocked) return prev;
  return { ...prev, selected: lv };
}
