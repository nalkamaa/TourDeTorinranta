import type { HandlingMode } from './PorschePhysics';
import type { ClipPoint, DriftZone } from './DriftArena';

/**
 * Drift Academy scoring: points flow while the car slides (more for angle and speed), chain into a combo
 * with a multiplier, and are banked when the drift ends. Drift zones grade how much of a corner was
 * drifted, clipping points reward rear-end precision, and a timed challenge awards stars and badges.
 * Pure logic, no rendering, so it is fully unit-tested.
 */

export type DriftAssistLevel = 'kids' | 'sport' | 'pro';
export type DriftSessionKind = 'challenge' | 'free';
export type ZoneGrade = 'perfect' | 'great' | 'good' | 'miss';

/** Physics drift-assist strength for each level (see PorschePhysics.driftAssist). */
export const DRIFT_ASSIST_VALUE: Record<DriftAssistLevel, number> = { kids: 1, sport: 0.5, pro: 0 };

export const DRIFT_LEVEL_LABEL: Record<DriftAssistLevel, string> = {
  kids: 'Kids Assist',
  sport: 'Sport Assist',
  pro: 'Pro',
};

/** The start screen's handling mode picks the drift assist: Easy (Kids) -> Kids, Sport -> Sport, Track -> Pro. */
export function driftLevelFor(mode: HandlingMode): DriftAssistLevel {
  return mode === 'easy' ? 'kids' : mode === 'sport' ? 'sport' : 'pro';
}

export const CHALLENGE_SECONDS = 90;

/** Score needed for 1, 2 and 3 stars in the 90 s challenge. */
export const STAR_THRESHOLDS: Record<DriftAssistLevel, [number, number, number]> = {
  kids: [8000, 20000, 38000],
  sport: [6000, 15000, 28000],
  pro: [5000, 14000, 26000],
};

export function starsFor(level: DriftAssistLevel, score: number): number {
  const t = STAR_THRESHOLDS[level];
  return score >= t[2] ? 3 : score >= t[1] ? 2 : score >= t[0] ? 1 : 0;
}

export const DRIFT_RULES = {
  minAngleDeg: 12,
  minSpeedMs: 5.5,
  spinAngleDeg: 100,
  /** Points per second at full angle factor and 60 km/h. */
  baseRate: 110,
  /** How long the car may grip between drifts before the chain is banked. */
  chainGraceSec: 1.2,
  /** Drift time per multiplier step. */
  multiplierStepSec: 2.0,
  maxMultiplier: 5,
  zoneMultiplier: 2,
  clipPoints: 250,
  clipRadiusM: { kids: 4.6, sport: 3.8, pro: 3.2 } as Record<DriftAssistLevel, number>,
  zoneBonus: { perfect: 800, great: 400, good: 150, miss: 0 } as Record<ZoneGrade, number>,
};

/** Angle factor: nothing below 10 deg, full at 35 deg, a little extra for big angles. */
export function angleFactor(angleDeg: number): number {
  const a = Math.abs(angleDeg);
  return Math.min(1, Math.max(0, (a - 10) / 25)) + Math.min(0.4, Math.max(0, (a - 35) / 40));
}

export function speedFactor(speedMs: number): number {
  return Math.min(1.5, Math.max(0.35, (speedMs * 3.6) / 60));
}

export function gradeZone(coverage: number, avgAngleDeg: number): ZoneGrade {
  if (coverage >= 0.8 && avgAngleDeg >= 25) return 'perfect';
  if (coverage >= 0.6) return 'great';
  if (coverage >= 0.35) return 'good';
  return 'miss';
}

export interface DriftFrame {
  dt: number;
  speedMs: number;
  /** Signed body slip angle (deg). */
  slipAngleDeg: number;
  /** Track position along the course (m). */
  s: number;
  /** World position of the rear axle (for clipping points). */
  rearX: number;
  rearZ: number;
  /** True on the frame the car hits a wall (a new impact, not a scrape). */
  wallHit: boolean;
}

export type DriftEvent =
  | { type: 'drift-start' }
  | { type: 'multiplier'; value: number }
  | { type: 'clip'; clip: ClipPoint; points: number }
  | { type: 'zone-enter'; zone: DriftZone }
  | { type: 'zone-exit'; zone: DriftZone; grade: ZoneGrade; bonus: number }
  | { type: 'chain-banked'; points: number }
  | { type: 'chain-lost'; reason: 'wall' | 'spin'; points: number }
  | { type: 'combo-reset'; reason: 'wall' | 'spin'; banked: number }
  | { type: 'finished' };

export interface DriftStats {
  longestDriftSec: number;
  bestChain: number;
  maxMultiplier: number;
  clipsHit: number;
  wallHits: number;
  perfectZones: number;
  zoneGrades: ZoneGrade[];
}

interface ZoneProgress {
  zone: DriftZone;
  dist: number;
  driftDist: number;
  angleDist: number;
}

export class DriftScorer {
  /** Banked score. */
  total = 0;
  /** Raw points of the running chain (before the multiplier). */
  chainRaw = 0;
  multiplier = 1;
  drifting = false;
  angleDeg = 0;
  timeLeft: number;
  finished = false;
  /** Current continuous drift (s). */
  driftTime = 0;
  activeZone: DriftZone | null = null;
  stats: DriftStats = DriftScorer.freshStats();

  private chainDriftTime = 0;
  private graceTimer = 0;
  private gapTimer = 0;
  private zoneProgress: ZoneProgress | null = null;
  private readonly clipArmed: boolean[];
  private prevS: number | null = null;

  constructor(
    private readonly zones: DriftZone[],
    private readonly clips: ClipPoint[],
    readonly level: DriftAssistLevel,
    readonly kind: DriftSessionKind
  ) {
    this.timeLeft = kind === 'challenge' ? CHALLENGE_SECONDS : Infinity;
    this.clipArmed = clips.map(() => true);
  }

  private static freshStats(): DriftStats {
    return { longestDriftSec: 0, bestChain: 0, maxMultiplier: 1, clipsHit: 0, wallHits: 0, perfectZones: 0, zoneGrades: [] };
  }

  /** Points of the running chain including its multiplier. */
  get chainPoints(): number {
    return Math.round(this.chainRaw * this.multiplier);
  }

  /** Banked score plus the running chain (what the big counter shows). */
  get liveScore(): number {
    return Math.round(this.total) + this.chainPoints;
  }

  get stars(): number {
    return starsFor(this.level, Math.round(this.total));
  }

  /** Track position jumped (reset to track, teleport): drop zone progress without grading it. */
  resync(): void {
    this.prevS = null;
    this.zoneProgress = null;
    this.activeZone = null;
  }

  update(f: DriftFrame): DriftEvent[] {
    const events: DriftEvent[] = [];
    if (this.finished) return events;

    if (this.kind === 'challenge') {
      this.timeLeft = Math.max(0, this.timeLeft - f.dt);
    }

    const absAngle = Math.abs(f.slipAngleDeg);
    this.angleDeg = absAngle;
    const spun = absAngle >= DRIFT_RULES.spinAngleDeg && f.speedMs > 2;
    const isDrifting = !spun && absAngle >= DRIFT_RULES.minAngleDeg && f.speedMs >= DRIFT_RULES.minSpeedMs;
    const inZone = this.updateZone(f, isDrifting, absAngle, events);

    if (f.wallHit) this.stats.wallHits++;
    if ((f.wallHit || spun) && (this.chainRaw > 0 || this.drifting)) {
      this.breakChain(f.wallHit ? 'wall' : 'spin', events);
    }

    if (isDrifting) {
      if (!this.drifting) {
        events.push({ type: 'drift-start' });
        if (this.gapTimer > 0.25) this.driftTime = 0;
      }
      this.drifting = true;
      this.graceTimer = 0;
      this.gapTimer = 0;
      this.driftTime += f.dt;
      this.stats.longestDriftSec = Math.max(this.stats.longestDriftSec, this.driftTime);

      const rate = DRIFT_RULES.baseRate * angleFactor(absAngle) * speedFactor(f.speedMs);
      this.chainRaw += rate * f.dt * (inZone ? DRIFT_RULES.zoneMultiplier : 1);
      this.chainDriftTime += f.dt;
      const earned = 1 + Math.floor(this.chainDriftTime / DRIFT_RULES.multiplierStepSec);
      if (earned > this.multiplier && this.multiplier < DRIFT_RULES.maxMultiplier) {
        this.setMultiplier(Math.min(DRIFT_RULES.maxMultiplier, earned), events);
      }
      this.checkClips(f, events);
    } else {
      this.drifting = false;
      this.gapTimer += f.dt;
      if (this.gapTimer > 0.25) this.driftTime = 0;
      if (this.chainRaw > 0) {
        this.graceTimer += f.dt;
        if (this.graceTimer >= DRIFT_RULES.chainGraceSec) this.bankChain(events);
      }
    }
    this.rearmClips(f);

    if (this.kind === 'challenge' && this.timeLeft <= 0) {
      if (this.chainRaw > 0) this.bankChain(events);
      this.finished = true;
      events.push({ type: 'finished' });
    }
    return events;
  }

  private setMultiplier(value: number, events: DriftEvent[]): void {
    this.multiplier = value;
    this.stats.maxMultiplier = Math.max(this.stats.maxMultiplier, value);
    events.push({ type: 'multiplier', value });
  }

  private bankChain(events: DriftEvent[]): void {
    const points = this.chainPoints;
    this.total += points;
    this.stats.bestChain = Math.max(this.stats.bestChain, points);
    if (points > 0) events.push({ type: 'chain-banked', points });
    this.resetChain();
  }

  private breakChain(reason: 'wall' | 'spin', events: DriftEvent[]): void {
    if (this.level === 'kids') {
      // Kids keep what they earned; only the combo starts over.
      const banked = this.chainPoints;
      this.total += banked;
      this.stats.bestChain = Math.max(this.stats.bestChain, banked);
      events.push({ type: 'combo-reset', reason, banked });
    } else {
      events.push({ type: 'chain-lost', reason, points: this.chainPoints });
    }
    this.resetChain();
    this.drifting = false;
    this.driftTime = 0;
  }

  private resetChain(): void {
    this.chainRaw = 0;
    this.chainDriftTime = 0;
    this.multiplier = 1;
    this.graceTimer = 0;
  }

  private checkClips(f: DriftFrame, events: DriftEvent[]): void {
    const r = DRIFT_RULES.clipRadiusM[this.level];
    this.clips.forEach((clip, i) => {
      if (!this.clipArmed[i]) return;
      if (Math.hypot(f.rearX - clip.x, f.rearZ - clip.z) > r) return;
      this.clipArmed[i] = false;
      const points = DRIFT_RULES.clipPoints * (clip.kind === 'outer' ? 1.2 : 1);
      this.chainRaw += points;
      this.stats.clipsHit++;
      events.push({ type: 'clip', clip, points: Math.round(points * this.multiplier) });
      if (this.multiplier < DRIFT_RULES.maxMultiplier) this.setMultiplier(this.multiplier + 1, events);
    });
  }

  /** A clip re-arms once the car is well away from it (next lap). */
  private rearmClips(f: DriftFrame): void {
    this.clips.forEach((clip, i) => {
      if (!this.clipArmed[i] && Math.hypot(f.rearX - clip.x, f.rearZ - clip.z) > 40) this.clipArmed[i] = true;
    });
  }

  /** Track zone entry / exit by course position; returns whether the car is inside a zone. */
  private updateZone(f: DriftFrame, drifting: boolean, absAngle: number, events: DriftEvent[]): boolean {
    const prevS = this.prevS;
    this.prevS = f.s;
    const zone = this.zones.find((z) => f.s >= z.sStart && f.s < z.sEnd) ?? null;
    const zp = this.zoneProgress;

    if (zp && zone !== zp.zone) {
      // Left the zone: grade it only when driven out of its far end.
      const exitedForward = prevS !== null && f.s >= zp.zone.sEnd && f.s - zp.zone.sEnd < 25;
      if (exitedForward && zp.dist > 5) {
        const coverage = zp.driftDist / zp.dist;
        const avgAngle = zp.driftDist > 0 ? zp.angleDist / zp.driftDist : 0;
        const grade = gradeZone(coverage, avgAngle);
        const bonus = DRIFT_RULES.zoneBonus[grade];
        this.total += bonus;
        this.stats.zoneGrades.push(grade);
        if (grade === 'perfect') this.stats.perfectZones++;
        events.push({ type: 'zone-exit', zone: zp.zone, grade, bonus });
      }
      this.zoneProgress = null;
    }

    if (zone && !this.zoneProgress) {
      // Count a zone only when driven into from its start (not after a reset part-way in).
      const enteredForward = prevS !== null && prevS < zone.sStart + 3 && f.s >= zone.sStart;
      if (enteredForward) {
        this.zoneProgress = { zone, dist: 0, driftDist: 0, angleDist: 0 };
        events.push({ type: 'zone-enter', zone });
      }
    }

    const active = this.zoneProgress;
    this.activeZone = active?.zone ?? null;
    if (active) {
      const ds = f.speedMs * f.dt;
      active.dist += ds;
      if (drifting) {
        active.driftDist += ds;
        active.angleDist += ds * absAngle;
      }
    }
    return active !== null;
  }
}

/* ---------- Persistent progress (localStorage) ---------- */

export const DRIFT_STORAGE_KEY = 'oulu_drift_academy';

export type DriftBadgeId = 'first-drift' | 'long-drift' | 'clip-hunter' | 'combo-king' | 'perfect-zone' | 'clean-run' | 'three-stars';

export const DRIFT_BADGES: Array<{ id: DriftBadgeId; icon: string; name: string; desc: string }> = [
  { id: 'first-drift', icon: '💨', name: 'First Slide', desc: 'Hold a drift for 1.5 s' },
  { id: 'long-drift', icon: '⏱️', name: 'Long Drift', desc: 'One drift lasting 5 s' },
  { id: 'clip-hunter', icon: '🎯', name: 'Clip Hunter', desc: '5 clipping points in one run' },
  { id: 'combo-king', icon: '🔥', name: 'Combo King', desc: 'Reach the ×5 multiplier' },
  { id: 'perfect-zone', icon: '💎', name: 'Perfect Zone', desc: 'Drift a whole zone at 25°+' },
  { id: 'clean-run', icon: '🛡️', name: 'Clean Run', desc: 'Finish a challenge with a star and no wall hits' },
  { id: 'three-stars', icon: '⭐', name: 'Drift Master', desc: 'Three stars in the challenge' },
];

export interface DriftProgress {
  best: Record<DriftAssistLevel, number>;
  stars: Record<DriftAssistLevel, number>;
  badges: DriftBadgeId[];
  kind: DriftSessionKind;
}

export function freshDriftProgress(): DriftProgress {
  return { best: { kids: 0, sport: 0, pro: 0 }, stars: { kids: 0, sport: 0, pro: 0 }, badges: [], kind: 'challenge' };
}

export function parseDriftProgress(raw: string | null): DriftProgress {
  const fresh = freshDriftProgress();
  if (!raw) return fresh;
  try {
    const data = JSON.parse(raw) as Partial<DriftProgress>;
    const levels: DriftAssistLevel[] = ['kids', 'sport', 'pro'];
    for (const lv of levels) {
      const b = Number(data.best?.[lv]);
      const s = Number(data.stars?.[lv]);
      fresh.best[lv] = Number.isFinite(b) && b > 0 ? Math.round(b) : 0;
      fresh.stars[lv] = Number.isFinite(s) ? Math.min(3, Math.max(0, Math.round(s))) : 0;
    }
    const known = new Set(DRIFT_BADGES.map((b) => b.id));
    fresh.badges = Array.isArray(data.badges) ? [...new Set(data.badges.filter((b) => known.has(b)))] : [];
    fresh.kind = data.kind === 'free' ? 'free' : 'challenge';
  } catch {
    // Corrupt storage: start over.
  }
  return fresh;
}

export function serializeDriftProgress(p: DriftProgress): string {
  return JSON.stringify(p);
}

/** Badges earned by what happened in a run (checked live and again at the end). */
export function badgesEarned(scorer: DriftScorer): DriftBadgeId[] {
  const out: DriftBadgeId[] = [];
  const st = scorer.stats;
  if (st.longestDriftSec >= 1.5) out.push('first-drift');
  if (st.longestDriftSec >= 5) out.push('long-drift');
  if (st.clipsHit >= 5) out.push('clip-hunter');
  if (st.maxMultiplier >= DRIFT_RULES.maxMultiplier) out.push('combo-king');
  if (st.perfectZones > 0) out.push('perfect-zone');
  if (scorer.kind === 'challenge' && scorer.finished) {
    const stars = scorer.stars;
    if (stars >= 1 && st.wallHits === 0) out.push('clean-run');
    if (stars >= 3) out.push('three-stars');
  }
  return out;
}

export interface DriftRunResult {
  progress: DriftProgress;
  newBest: boolean;
  previousBest: number;
  newBadges: DriftBadgeId[];
}

/** Store a run: best score and stars (challenge only) and any new badges. */
export function recordDriftRun(p: DriftProgress, scorer: DriftScorer): DriftRunResult {
  const level = scorer.level;
  const score = Math.round(scorer.total);
  const previousBest = p.best[level];
  const next: DriftProgress = {
    best: { ...p.best },
    stars: { ...p.stars },
    badges: [...p.badges],
    kind: p.kind,
  };
  let newBest = false;
  if (scorer.kind === 'challenge') {
    if (score > previousBest) {
      next.best[level] = score;
      newBest = true;
    }
    next.stars[level] = Math.max(next.stars[level], scorer.stars);
  }
  const newBadges = badgesEarned(scorer).filter((b) => !next.badges.includes(b));
  next.badges.push(...newBadges);
  return { progress: next, newBest, previousBest, newBadges };
}
