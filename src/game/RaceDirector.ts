import { wrapDelta } from './RaceAI';

export interface RaceEntrant {
  id: string;
  name: string;
  color: string; // CSS hex
  isPlayer: boolean;
}

export interface GridSlot {
  backM: number; // metres behind the start/finish line
  lateralM: number; // + right of centerline
}

export interface StandingRow {
  id: string;
  name: string;
  color: string;
  isPlayer: boolean;
  position: number; // 1-based
  lap: number; // current lap (1-based, capped at totalLaps)
  progressM: number; // total race distance covered
  finished: boolean;
  finishTime: number | null;
  /** Seconds behind the leader (0 for the leader), from timing-loop crossings. */
  gapToLeader: number | null;
  /** Seconds relative to the player: + = this car is behind the player, - = ahead. */
  gapToPlayer: number | null;
}

/**
 * Staggered two-column grid: pole on the left, each next slot 4 m further back on the other side.
 */
export function buildGrid(count: number, poleBackM = 7, staggerM = 4, columnOffsetM = 2.3): GridSlot[] {
  const slots: GridSlot[] = [];
  for (let i = 0; i < count; i++) {
    slots.push({ backM: poleBackM + i * staggerM, lateralM: i % 2 === 0 ? -columnOffsetM : columnOffsetM });
  }
  return slots;
}

/** Spacing of the virtual timing loops used for live gaps. */
const TIMING_STEP_M = 25;

class EntrantProgress {
  progress = 0;
  prevS = 0;
  finished = false;
  finishTime: number | null = null;
  /** crossings[k] = race time when progress first reached k * TIMING_STEP_M. */
  crossings: number[] = [];

  reset(initialS: number, totalLength: number): void {
    // On the grid the car sits just *behind* the line (s close to L): count that as negative distance.
    this.progress = initialS > totalLength * 0.5 ? initialS - totalLength : initialS;
    this.prevS = initialS;
    this.finished = false;
    this.finishTime = null;
    this.crossings = [];
  }

  advance(s: number, totalLength: number, raceTime: number): void {
    this.progress += wrapDelta(s, this.prevS, totalLength);
    this.prevS = s;
    const mark = Math.floor(this.progress / TIMING_STEP_M);
    while (this.crossings.length <= mark && mark >= 0) {
      this.crossings.push(raceTime);
    }
  }
}

/**
 * Race director: tracks every car's race distance, positions, live gaps and the finishing order.
 * Pure logic (no Three.js scene / DOM) so it can be unit tested headless.
 */
export class RaceDirector {
  raceTime = 0;
  private readonly progress = new Map<string, EntrantProgress>();
  private finishOrder: string[] = [];

  constructor(
    readonly entrants: RaceEntrant[],
    readonly totalLength: number,
    readonly totalLaps: number
  ) {
    for (const e of entrants) this.progress.set(e.id, new EntrantProgress());
  }

  get raceDistance(): number {
    return this.totalLength * this.totalLaps;
  }

  get playerId(): string | null {
    return this.entrants.find((e) => e.isPlayer)?.id ?? null;
  }

  reset(initialS: Record<string, number>): void {
    this.raceTime = 0;
    this.finishOrder = [];
    for (const e of this.entrants) {
      this.progress.get(e.id)!.reset(initialS[e.id] ?? 0, this.totalLength);
    }
  }

  /**
   * Advance the race clock and every car's distance. AI cars take the flag once they cover the full
   * race distance; the player's flag comes from their LapTracker via `markFinished`.
   * Returns ids that finished during this update.
   */
  update(dt: number, sById: Record<string, number>, running: boolean): string[] {
    if (!running) return [];
    this.raceTime += dt;
    const justFinished: string[] = [];
    for (const e of this.entrants) {
      const p = this.progress.get(e.id)!;
      const s = sById[e.id];
      if (s === undefined) continue;
      p.advance(s, this.totalLength, this.raceTime);
      if (!e.isPlayer && !p.finished && p.progress >= this.raceDistance) {
        this.finishEntrant(e.id);
        justFinished.push(e.id);
      }
    }
    return justFinished;
  }

  markFinished(id: string): void {
    const p = this.progress.get(id);
    if (!p || p.finished) return;
    this.finishEntrant(id);
  }

  private finishEntrant(id: string): void {
    const p = this.progress.get(id)!;
    p.finished = true;
    p.finishTime = this.raceTime;
    this.finishOrder.push(id);
  }

  isFinished(id: string): boolean {
    return this.progress.get(id)?.finished ?? false;
  }

  getProgress(id: string): number {
    return this.progress.get(id)?.progress ?? 0;
  }

  /** Time (s) at which `id` first reached race distance `d`, or null if not yet. */
  private crossingTime(id: string, d: number): number | null {
    const p = this.progress.get(id);
    if (!p || d < 0) return null;
    const k = Math.floor(d / TIMING_STEP_M);
    return k < p.crossings.length ? p.crossings[k] : null;
  }

  /**
   * Gap in seconds of `behindId` to `aheadId` at the most recent timing loop `behindId` has passed.
   */
  timeGap(behindId: string, aheadId: string): number | null {
    const pb = this.progress.get(behindId);
    if (!pb) return null;
    const loop = Math.floor(Math.min(pb.progress, this.raceDistance) / TIMING_STEP_M) * TIMING_STEP_M;
    const tb = this.crossingTime(behindId, loop);
    const ta = this.crossingTime(aheadId, loop);
    if (tb === null || ta === null) return null;
    return tb - ta;
  }

  getStandings(): StandingRow[] {
    const rows = this.entrants.map((e) => {
      const p = this.progress.get(e.id)!;
      return { e, p };
    });
    const finishIdx = (id: string) => this.finishOrder.indexOf(id);
    rows.sort((a, b) => {
      const fa = finishIdx(a.e.id);
      const fb = finishIdx(b.e.id);
      if (fa >= 0 && fb >= 0) return fa - fb;
      if (fa >= 0) return -1;
      if (fb >= 0) return 1;
      return b.p.progress - a.p.progress;
    });

    const leaderId = rows[0]?.e.id;
    const playerId = this.playerId;
    const playerPos = rows.findIndex((r) => r.e.id === playerId);

    return rows.map((r, idx) => {
      let gapToLeader: number | null = idx === 0 ? 0 : null;
      if (idx > 0 && leaderId) {
        gapToLeader = r.p.finished && rows[0].p.finishTime !== null && r.p.finishTime !== null
          ? r.p.finishTime - rows[0].p.finishTime
          : this.timeGap(r.e.id, leaderId);
      }
      let gapToPlayer: number | null = null;
      if (playerId && r.e.id !== playerId && playerPos >= 0) {
        gapToPlayer = idx > playerPos ? this.timeGap(r.e.id, playerId) : this.negate(this.timeGap(playerId, r.e.id));
      } else if (r.e.id === playerId) {
        gapToPlayer = 0;
      }
      const lap = Math.min(this.totalLaps, Math.max(1, Math.floor(Math.max(0, r.p.progress) / this.totalLength) + 1));
      return {
        id: r.e.id,
        name: r.e.name,
        color: r.e.color,
        isPlayer: r.e.isPlayer,
        position: idx + 1,
        lap,
        progressM: r.p.progress,
        finished: r.p.finished,
        finishTime: r.p.finishTime,
        gapToLeader,
        gapToPlayer,
      };
    });
  }

  private negate(v: number | null): number | null {
    return v === null ? null : -v;
  }

  /** Player's current race position (1-based), or 0 if there is no player entrant. */
  getPlayerPosition(): number {
    const pid = this.playerId;
    if (!pid) return 0;
    return this.getStandings().find((r) => r.id === pid)?.position ?? 0;
  }
}
