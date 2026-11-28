import { describe, expect, it } from 'vitest';
import { CarInput, PorschePhysics } from '../src/game/PorschePhysics';
import { TrackSpline } from '../src/game/TrackSpline';
import { ARENA_HALF_WIDTH, buildDriftArena } from '../src/game/DriftArena';
import {
  CHALLENGE_SECONDS,
  DRIFT_ASSIST_VALUE,
  DRIFT_RULES,
  DriftAssistLevel,
  DriftFrame,
  DriftScorer,
  freshDriftProgress,
  gradeZone,
  parseDriftProgress,
  recordDriftRun,
  serializeDriftProgress,
  starsFor,
} from '../src/game/DriftScoring';
import { DriftBot } from './helpers/driftBot';
import { trackFromPolyline } from './helpers/syntheticTrack';

const layout = buildDriftArena();
const track = new TrackSpline(layout.meta);

function frame(over: Partial<DriftFrame> = {}): DriftFrame {
  return { dt: 1 / 60, speedMs: 15, slipAngleDeg: 0, s: 5, rearX: 1e6, rearZ: 1e6, wallHit: false, ...over };
}

function input(over: Partial<CarInput> = {}): CarInput {
  return { throttle: 0, brake: 0, steer: 0, handbrake: false, isAnalog: false, inputSource: 'keyboard', ...over };
}

/** Bot run on the arena; returns the scorer after `secs`. */
function botRun(level: DriftAssistLevel, secs = CHALLENGE_SECONDS) {
  const car = new PorschePhysics(track);
  car.driftAssist = DRIFT_ASSIST_VALUE[level];
  car.resetToStart();
  const bot = new DriftBot(track, car);
  const scorer = new DriftScorer(layout.zones, layout.clips, level, 'challenge');
  const dt = 1 / 60;
  let lastHits = 0;
  let maxSlip = 0;
  for (let i = 0; i < secs / dt; i++) {
    const tel = car.step(dt, bot.input(dt), true);
    const hit = car.wallHits > lastHits;
    lastHits = car.wallHits;
    maxSlip = Math.max(maxSlip, Math.abs(tel.slipAngleDeg));
    const f = car.getForwardVector();
    scorer.update({
      dt,
      speedMs: tel.speedMs,
      slipAngleDeg: tel.slipAngleDeg,
      s: tel.trackSample.s,
      rearX: car.position.x - f.x * 1.2,
      rearZ: car.position.z - f.z * 1.2,
      wallHit: hit,
    });
  }
  return { scorer, car, maxSlip };
}

describe('Drift arena layout', () => {
  it('is a closed loop with valid zones and clips', () => {
    expect(track.totalLength).toBeGreaterThan(380);
    expect(track.totalLength).toBeLessThan(520);
    const pts = track.points;
    expect(pts[0].distanceTo(pts[pts.length - 1])).toBeLessThan(3);
    expect(layout.zones).toHaveLength(5);
    for (let i = 0; i < layout.zones.length; i++) {
      const z = layout.zones[i];
      expect(z.sEnd).toBeGreaterThan(z.sStart);
      expect(z.sEnd).toBeLessThanOrEqual(track.totalLength);
      if (i > 0) expect(z.sStart).toBeGreaterThanOrEqual(layout.zones[i - 1].sEnd);
    }
    expect(layout.clips.length).toBeGreaterThanOrEqual(5);
    for (const c of layout.clips) {
      const z = layout.zones[c.zone];
      expect(c.s).toBeGreaterThanOrEqual(z.sStart);
      expect(c.s).toBeLessThanOrEqual(z.sEnd);
      expect(Math.abs(c.lateral)).toBeLessThan(ARENA_HALF_WIDTH);
    }
  });

  it('never folds back onto itself (non-neighbouring parts stay apart)', () => {
    const pts = track.points;
    const n = pts.length;
    let minGap = Infinity;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const sep = Math.min(j - i, n - (j - i));
        if (sep * 2 < 60) continue; // neighbours along the course
        minGap = Math.min(minGap, Math.hypot(pts[i].x - pts[j].x, pts[i].z - pts[j].z));
      }
    }
    expect(minGap).toBeGreaterThan(ARENA_HALF_WIDTH * 2 + 4);
  });
});

describe('DriftScorer', () => {
  it('scores only real slides and multiplies chains', () => {
    const sc = new DriftScorer(layout.zones, layout.clips, 'kids', 'free');
    for (let i = 0; i < 60; i++) sc.update(frame({ slipAngleDeg: 5 }));
    expect(sc.liveScore).toBe(0);
    for (let i = 0; i < 60; i++) sc.update(frame({ slipAngleDeg: 30, speedMs: 3 }));
    expect(sc.liveScore).toBe(0);
    for (let i = 0; i < 60 * 5; i++) sc.update(frame({ slipAngleDeg: 30 }));
    expect(sc.chainPoints).toBeGreaterThan(0);
    expect(sc.multiplier).toBeGreaterThanOrEqual(2);
    // Straighten up: the chain banks after the grace period.
    const before = sc.liveScore;
    for (let i = 0; i < 60 * (DRIFT_RULES.chainGraceSec + 0.5); i++) sc.update(frame({ slipAngleDeg: 0 }));
    expect(sc.chainPoints).toBe(0);
    expect(Math.round(sc.total)).toBe(before);
    expect(sc.stats.longestDriftSec).toBeGreaterThan(4.5);
  });

  it('bigger angle and speed score more', () => {
    const run = (angle: number, speed: number) => {
      const sc = new DriftScorer([], [], 'sport', 'free');
      for (let i = 0; i < 60; i++) sc.update(frame({ slipAngleDeg: angle, speedMs: speed }));
      return sc.chainRaw;
    };
    expect(run(35, 15)).toBeGreaterThan(run(15, 15));
    expect(run(30, 20)).toBeGreaterThan(run(30, 8));
  });

  it('a wall hit loses the chain on Pro but only resets the combo for kids', () => {
    const drift = (sc: DriftScorer) => {
      for (let i = 0; i < 60 * 3; i++) sc.update(frame({ slipAngleDeg: 30 }));
      return sc.update(frame({ slipAngleDeg: 30, wallHit: true }));
    };
    const pro = new DriftScorer([], [], 'pro', 'free');
    expect(drift(pro).some((e) => e.type === 'chain-lost')).toBe(true);
    expect(pro.total).toBe(0);
    const kids = new DriftScorer([], [], 'kids', 'free');
    expect(drift(kids).some((e) => e.type === 'combo-reset')).toBe(true);
    expect(kids.total).toBeGreaterThan(0);
    expect(kids.multiplier).toBe(1);
  });

  it('awards clips when the rear swings past a post while drifting', () => {
    const clip = layout.clips[0];
    const sc = new DriftScorer(layout.zones, layout.clips, 'kids', 'free');
    for (let i = 0; i < 30; i++) sc.update(frame({ slipAngleDeg: 25, s: clip.s - 3 }));
    const events = sc.update(frame({ slipAngleDeg: 25, s: clip.s, rearX: clip.x + 1, rearZ: clip.z }));
    expect(events.some((e) => e.type === 'clip')).toBe(true);
    expect(sc.stats.clipsHit).toBe(1);
    // Not again until re-armed on the next lap.
    expect(sc.update(frame({ slipAngleDeg: 25, s: clip.s, rearX: clip.x, rearZ: clip.z })).some((e) => e.type === 'clip')).toBe(false);
  });

  it('grades zones and ends the challenge on time', () => {
    expect(gradeZone(0.95, 35)).toBe('perfect');
    expect(gradeZone(0.1, 10)).toBe('miss');
    const sc = new DriftScorer(layout.zones, layout.clips, 'kids', 'challenge');
    let finished = false;
    for (let i = 0; i < 60 * (CHALLENGE_SECONDS + 1); i++) {
      if (sc.update(frame()).some((e) => e.type === 'finished')) finished = true;
    }
    expect(finished).toBe(true);
    expect(sc.finished).toBe(true);
    expect(sc.timeLeft).toBe(0);
  });

  it('star thresholds rise with the score', () => {
    expect(starsFor('kids', 0)).toBe(0);
    expect(starsFor('kids', 8000)).toBe(1);
    expect(starsFor('kids', 1e6)).toBe(3);
  });
});

describe('Drift progress persistence', () => {
  it('round-trips and survives junk', () => {
    expect(parseDriftProgress(null)).toEqual(freshDriftProgress());
    expect(parseDriftProgress('{nope')).toEqual(freshDriftProgress());
    const p = freshDriftProgress();
    p.best.sport = 12345;
    p.badges.push('first-drift');
    expect(parseDriftProgress(serializeDriftProgress(p))).toEqual(p);
  });

  it('records bests and badges only when earned', () => {
    const sc = new DriftScorer([], [], 'kids', 'challenge');
    for (let i = 0; i < 60 * 6; i++) sc.update(frame({ slipAngleDeg: 30 }));
    for (let i = 0; i < 60 * CHALLENGE_SECONDS; i++) sc.update(frame());
    const r = recordDriftRun(freshDriftProgress(), sc);
    expect(r.newBest).toBe(true);
    expect(r.progress.best.kids).toBe(Math.round(sc.total));
    expect(r.newBadges).toContain('first-drift');
    expect(r.newBadges).toContain('long-drift');
    const again = recordDriftRun(r.progress, sc);
    expect(again.newBest).toBe(false);
    expect(again.newBadges).toEqual([]);
  });
});

describe('Drift handling', () => {
  function circle(R: number, hw: number) {
    const n = Math.round((2 * Math.PI * R) / 2);
    const pts: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      pts.push([R * Math.cos(a), R * Math.sin(a)]);
    }
    return trackFromPolyline(pts, hw);
  }

  it('is off by default so the normal modes are unchanged', () => {
    const car = new PorschePhysics(circle(45, 16));
    expect(car.driftAssist).toBeNull();
    const a = new PorschePhysics(circle(45, 16));
    const b = new PorschePhysics(circle(45, 16));
    b.driftAssist = 1;
    b.driftAssist = null;
    for (const c of [a, b]) c.setPose(0, 0, 0, 0);
    for (let i = 0; i < 600; i++) {
      const inp = input({ throttle: 1, steer: i > 200 ? 0.5 : 0 });
      a.step(1 / 120, inp, true);
      b.step(1 / 120, inp, true);
    }
    expect(b.position.x).toBe(a.position.x);
    expect(b.position.z).toBe(a.position.z);
  });

  it('kids assist holds a handbrake drift with plain keyboard input and never spins', () => {
    const car = new PorschePhysics(circle(45, 16));
    car.driftAssist = DRIFT_ASSIST_VALUE.kids;
    car.setPose(0, 0, 0, 0);
    const dt = 1 / 120;
    let drift = 0;
    let maxSlip = 0;
    for (let i = 0; i < 10 / dt; i++) {
      const t = i * dt;
      const inp = t < 3 ? input({ throttle: 1, steer: t > 2.5 ? -1 : -0.3 }) : t < 3.3 ? input({ throttle: 1, steer: -1, handbrake: true }) : input({ throttle: 1, steer: -0.6 });
      const tel = car.step(dt, inp, true);
      if (t > 4) {
        maxSlip = Math.max(maxSlip, Math.abs(tel.slipAngleDeg));
        if (Math.abs(tel.slipAngleDeg) > DRIFT_RULES.minAngleDeg) drift += dt;
      }
    }
    expect(drift).toBeGreaterThan(4);
    expect(maxSlip).toBeLessThan(DRIFT_RULES.spinAngleDeg);
  });

  it('a simple kid-style bot earns at least one star with kids assist', () => {
    const { scorer, maxSlip } = botRun('kids');
    expect(scorer.stars).toBeGreaterThanOrEqual(1);
    expect(scorer.stats.longestDriftSec).toBeGreaterThan(1.5);
    expect(maxSlip).toBeLessThan(120);
  });
});
