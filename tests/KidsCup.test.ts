import { describe, expect, it } from 'vitest';
import {
  KIDS_LEVELS,
  KIDS_PRACTICE,
  freshKidsProgress,
  getKidsLevel,
  kidsOpponentPace,
  parseKidsProgress,
  recordKidsResult,
  selectKidsLevel,
  serializeKidsProgress,
} from '../src/game/KidsCup';
import type { KidsLevel } from '../src/game/KidsCup';
import { CarInput, EASY_TOP_SPEED_MS } from '../src/game/PorschePhysics';
import { RaceResult, loadOuluTrack, simulateRace } from './helpers/raceSim';
import { weatherGrip } from '../src/game/Weather';

describe('Kids Cup: level ladder', () => {
  it('has five levels that get harder every step', () => {
    expect(KIDS_LEVELS).toHaveLength(5);
    expect(KIDS_LEVELS.map((l) => l.level)).toEqual([1, 2, 3, 4, 5]);
    for (let i = 1; i < KIDS_LEVELS.length; i++) {
      const prev = KIDS_LEVELS[i - 1];
      const cur = KIDS_LEVELS[i];
      expect(cur.pace).toBeGreaterThan(prev.pace);
      expect(cur.waitMax).toBeLessThan(prev.waitMax);
      expect(cur.opponents).toBeGreaterThanOrEqual(prev.opponents);
      expect(cur.topSpeedMs).toBeGreaterThanOrEqual(prev.topSpeedMs);
    }
    expect(KIDS_LEVELS[0].topSpeedMs).toBe(EASY_TOP_SPEED_MS);
    expect(KIDS_LEVELS[4].waitMax).toBe(0);
  });

  it('levels alternate day and night, and the last two are raced on winter snow', () => {
    expect(KIDS_LEVELS.map((l) => l.timeOfDay)).toEqual(['golden', 'night', 'golden', 'night', 'golden']);
    expect(KIDS_LEVELS.map((l) => l.weather)).toEqual(['dry', 'dry', 'dry', 'winter', 'winter']);
    for (let i = 1; i < KIDS_LEVELS.length; i++) {
      expect(KIDS_LEVELS[i].timeOfDay).not.toBe(KIDS_LEVELS[i - 1].timeOfDay);
    }
  });

  it('level 4 is driven the other way round; the others use the usual direction', () => {
    expect(KIDS_LEVELS.map((l) => l.reversed)).toEqual([false, false, false, true, false]);
  });

  it('rubber-band: rivals ahead ease off, rivals behind push, both capped', () => {
    const l1 = getKidsLevel(1);
    expect(kidsOpponentPace(l1, 0)).toBeCloseTo(l1.pace);
    expect(kidsOpponentPace(l1, 5000)).toBeCloseTo(l1.pace * (1 - l1.waitMax));
    expect(kidsOpponentPace(l1, -5000)).toBeCloseTo(l1.pace * (1 + l1.pushMax));
    // Level 5 never waits for the player.
    const l5 = getKidsLevel(5);
    expect(kidsOpponentPace(l5, 5000)).toBeCloseTo(l5.pace);
  });

  it('getKidsLevel clamps out-of-range levels', () => {
    expect(getKidsLevel(0).level).toBe(1);
    expect(getKidsLevel(9).level).toBe(5);
  });
});

describe('Kids Cup: progress', () => {
  it('starts with only level 1 unlocked', () => {
    const p = freshKidsProgress();
    expect(p.unlocked).toBe(1);
    expect(p.selected).toBe(1);
    expect(p.champion).toBe(false);
    expect(p.best).toEqual([null, null, null, null, null]);
  });

  it('a win unlocks and selects the next level; a loss keeps the level', () => {
    let p = freshKidsProgress();
    const lost = recordKidsResult(p, 1, 3);
    expect(lost.won).toBe(false);
    expect(lost.unlockedLevel).toBeNull();
    expect(lost.progress.unlocked).toBe(1);
    expect(lost.progress.best[0]).toBe(3);
    expect(lost.nextLevel).toBe(1);

    const won = recordKidsResult(lost.progress, 1, 1);
    expect(won.won).toBe(true);
    expect(won.unlockedLevel).toBe(2);
    expect(won.progress.unlocked).toBe(2);
    expect(won.progress.selected).toBe(2);
    expect(won.progress.best[0]).toBe(1);
    // Input is not mutated.
    expect(lost.progress.unlocked).toBe(1);
    p = won.progress;

    // Winning an earlier level again does not re-unlock anything.
    const again = recordKidsResult({ ...p, selected: 1 }, 1, 1);
    expect(again.unlockedLevel).toBeNull();
    expect(again.progress.unlocked).toBe(2);
  });

  it('keeps the best (lowest) finishing position per level', () => {
    let p = recordKidsResult(freshKidsProgress(), 1, 4).progress;
    p = recordKidsResult(p, 1, 2).progress;
    p = recordKidsResult(p, 1, 5).progress;
    expect(p.best[0]).toBe(2);
  });

  it('winning all five levels in order makes a champion (ceremony) only on level 5', () => {
    let p = freshKidsProgress();
    for (let lv = 1; lv <= 5; lv++) {
      const o = recordKidsResult(p, lv, 1);
      expect(o.becameChampion).toBe(lv === 5);
      p = o.progress;
    }
    expect(p.unlocked).toBe(5);
    expect(p.champion).toBe(true);
    expect(p.selected).toBe(5);
    expect(p.best).toEqual([1, 1, 1, 1, 1]);
  });

  it('locked levels cannot be selected; practice always can', () => {
    const p = freshKidsProgress();
    expect(selectKidsLevel(p, 3).selected).toBe(1);
    expect(selectKidsLevel(p, KIDS_PRACTICE).selected).toBe(KIDS_PRACTICE);
    const p3 = { ...p, unlocked: 3 };
    expect(selectKidsLevel(p3, 3).selected).toBe(3);
    expect(selectKidsLevel(p3, 2).selected).toBe(2);
  });

  it('round-trips through localStorage JSON and survives junk', () => {
    const p = recordKidsResult(recordKidsResult(freshKidsProgress(), 1, 1).progress, 2, 3).progress;
    expect(parseKidsProgress(serializeKidsProgress(p))).toEqual(p);
    expect(parseKidsProgress(null)).toEqual(freshKidsProgress());
    expect(parseKidsProgress('{not json')).toEqual(freshKidsProgress());
    expect(parseKidsProgress('{"unlocked":99,"selected":7,"best":[1,"x",-2]}')).toEqual({
      unlocked: 5,
      selected: 5,
      best: [1, null, null, null, null],
      champion: false,
    });
    // A selection above the unlocked level is pulled back down.
    expect(parseKidsProgress('{"unlocked":2,"selected":4}').selected).toBe(2);
    expect(parseKidsProgress('{"unlocked":2,"selected":0}').selected).toBe(KIDS_PRACTICE);
  });
});

// --- Simulated races on the real Oulu circuit --------------------------------------------

const track = loadOuluTrack();

/** A kid who keeps the throttle floored and lets the Easy assists handle the corners. */
const floorIt = (i: CarInput): CarInput => ({ ...i, throttle: 1, brake: 0 });

/** Same kid but less tidy: weaves around the line and lifts now and then. */
function sloppyKid(): (i: CarInput) => CarInput {
  let t = 0;
  return (i) => {
    t += 1 / 60;
    const lift = Math.sin(t * 0.9) > 0.85;
    return {
      ...i,
      throttle: lift ? 0.3 : 1,
      brake: 0,
      steer: Math.max(-1, Math.min(1, i.steer + 0.25 * Math.sin(t * 1.7))),
    };
  };
}

const fastKid = { skill: 1.1, laneBias: 0, aggression: 0.7, seed: 7 };
const carefulDriver = { skill: 0.95, laneBias: 0, aggression: 0.7, seed: 7 };

function playerPos(r: RaceResult): number {
  return r.director.getPlayerPosition();
}

function fastestRival(r: RaceResult): number {
  return Math.min(
    ...r.director
      .getStandings()
      .filter((row) => !row.isPlayer)
      .map((row) => row.finishTime ?? Infinity)
  );
}

describe('Kids Cup: simulated races', () => {
  /** Level 4 is driven the other way round; every other level uses the usual direction. */
  const trackFor = (lv: KidsLevel) => (lv.reversed ? track.reversed() : track);

  const races = KIDS_LEVELS.map((lv) => ({
    lv,
    fast: simulateRace(trackFor(lv), 'easy', 0, fastKid, 400, 1 / 60, { kidsLevel: lv, playerInput: floorIt }),
    sloppy: simulateRace(trackFor(lv), 'easy', 0, fastKid, 400, 1 / 60, { kidsLevel: lv, playerInput: sloppyKid() }),
  }));

  it('every level runs a full, clean field with the level top speed and road grip', () => {
    for (const { lv, fast, sloppy } of races) {
      expect(fast.cars).toHaveLength(lv.opponents + 1);
      expect(fast.cars.every((c) => fast.director.isFinished(c.id))).toBe(true);
      expect(fast.cars.every((c) => c.physics.easyTopSpeedMs === lv.topSpeedMs)).toBe(true);
      expect(fast.cars.every((c) => c.physics.surfaceGrip === weatherGrip(lv.weather))).toBe(true);
      expect(fast.cars.reduce((a, c) => a + c.recoveries, 0)).toBe(0);
      expect(sloppy.cars.reduce((a, c) => a + c.recoveries, 0)).toBe(0);
    }
  });

  it('rivals get faster on every level (same dry road)', () => {
    const times = KIDS_LEVELS.map((lv) =>
      fastestRival(simulateRace(trackFor(lv), 'easy', 0, fastKid, 400, 1 / 60, { kidsLevel: lv, playerInput: floorIt, surfaceGrip: 1 }))
    );
    // L4 and L5 are tuned for snow, so on a dry road they sit closer together.
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeLessThan(times[i - 1] - (i >= 4 ? 0 : 2));
  });

  it('winter snow is slower for everyone, but the kid stays off the barriers', () => {
    for (const { lv, fast } of races.filter((r) => r.lv.weather === 'winter')) {
      const dry = simulateRace(trackFor(lv), 'easy', 0, fastKid, 400, 1 / 60, { kidsLevel: lv, playerInput: floorIt, surfaceGrip: 1 });
      const playerTime = (r: RaceResult) => r.director.getStandings().find((row) => row.isPlayer)!.finishTime ?? Infinity;
      expect(playerTime(fast)).toBeGreaterThan(playerTime(dry) + 15);
      expect(fastestRival(fast)).toBeGreaterThan(fastestRival(dry) + 15);
      const kid = fast.cars.find((c) => c.id === 'player')!;
      expect(kid.physics.wallHits).toBeLessThanOrEqual(2);
    }
  });

  it('the winter levels keep getting harder: the winning margin shrinks level by level', () => {
    const margins = races.map(({ fast }) => {
      const p = fast.director.getStandings().find((r) => r.isPlayer)!.finishTime ?? Infinity;
      return fastestRival(fast) - p;
    });
    expect(margins[3]).toBeLessThan(margins[2]);
    expect(margins[4]).toBeLessThan(margins[3]);
  });

  it('a fast kid wins all five levels, but level 5 is close', () => {
    for (const { fast } of races) expect(playerPos(fast)).toBe(1);
    const l5 = races[4].fast;
    const margin = fastestRival(l5) - (l5.director.getStandings().find((r) => r.isPlayer)!.finishTime ?? 0);
    expect(margin).toBeGreaterThan(0);
    expect(margin).toBeLessThan(8);
  });

  it('a less tidy kid wins the early levels but not the Grand Prix', () => {
    for (const { lv, sloppy } of races) {
      if (lv.level <= 3) expect(playerPos(sloppy)).toBe(1);
    }
    expect(playerPos(races[4].sloppy)).toBeGreaterThan(1);
  });

  it('a careful, steady driver still wins level 1 but is outpaced at level 5', () => {
    const l1 = simulateRace(track, 'easy', 0, carefulDriver, 400, 1 / 60, { kidsLevel: KIDS_LEVELS[0] });
    const l5 = simulateRace(track, 'easy', 0, carefulDriver, 400, 1 / 60, { kidsLevel: KIDS_LEVELS[4] });
    expect(playerPos(l1)).toBe(1);
    expect(playerPos(l5)).toBeGreaterThan(3);
  });
});
