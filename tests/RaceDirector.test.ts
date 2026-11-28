import { describe, expect, it } from 'vitest';
import { RaceDirector, buildGrid } from '../src/game/RaceDirector';

const L = 1000;

function makeDirector() {
  const d = new RaceDirector(
    [
      { id: 'player', name: 'You', color: '#c40c26', isPlayer: true },
      { id: 'a', name: 'Aino', color: '#f2c118', isPlayer: false },
      { id: 'b', name: 'Eetu', color: '#1f5fd1', isPlayer: false },
    ],
    L,
    3
  );
  return d;
}

/** Drive every car at a constant speed (m/s) for `seconds`, starting from current s values. */
function run(d: RaceDirector, s: Record<string, number>, speeds: Record<string, number>, seconds: number, dt = 0.05) {
  const finished: string[] = [];
  for (let t = 0; t < seconds - 1e-9; t += dt) {
    for (const id of Object.keys(s)) s[id] = (s[id] + speeds[id] * dt) % L;
    finished.push(...d.update(dt, s, true));
  }
  return finished;
}

describe('RaceDirector: grid', () => {
  it('builds a staggered two-column grid from pole backwards', () => {
    const g = buildGrid(6);
    expect(g).toHaveLength(6);
    expect(g[0].backM).toBe(7);
    for (let i = 1; i < g.length; i++) {
      expect(g[i].backM).toBeGreaterThan(g[i - 1].backM);
      expect(Math.sign(g[i].lateralM)).toBe(-Math.sign(g[i - 1].lateralM));
    }
    // Cars in the same column are at least a car length + margin apart.
    expect(g[2].backM - g[0].backM).toBeGreaterThan(4.57 + 2);
  });
});

describe('RaceDirector: progress, positions and finishing', () => {
  it('counts grid slots behind the line as negative distance, so the pole sitter leads', () => {
    const d = makeDirector();
    d.reset({ a: L - 7, b: L - 11, player: L - 15 });
    const st = d.getStandings();
    expect(st.map((r) => r.id)).toEqual(['a', 'b', 'player']);
    expect(st[0].progressM).toBeCloseTo(-7);
    expect(st.every((r) => r.lap === 1)).toBe(true);
    expect(d.getPlayerPosition()).toBe(3);
  });

  it('tracks laps across the start/finish line and ranks by distance', () => {
    const d = makeDirector();
    const s = { a: L - 7, b: L - 11, player: L - 15 };
    d.reset(s);
    run(d, s, { a: 40, b: 30, player: 50 }, 30); // player is fastest
    const st = d.getStandings();
    expect(st[0].id).toBe('player');
    expect(st[0].lap).toBe(2); // 50 * 30 - 15 = 1485 m -> on lap 2
    expect(d.getProgress('player')).toBeCloseTo(1485, 0);
  });

  it('AI cars take the flag at full race distance; the player only via markFinished', () => {
    const d = makeDirector();
    const s = { a: L - 7, b: L - 11, player: L - 15 };
    d.reset(s);
    const finished = run(d, s, { a: 50, b: 45, player: 55 }, 70);
    expect(finished).toContain('a');
    expect(finished).toContain('b');
    expect(finished).not.toContain('player');
    expect(d.isFinished('player')).toBe(false);
    d.markFinished('player');
    expect(d.isFinished('player')).toBe(true);
    // Finish order beats raw distance: a and b finished first.
    expect(d.getStandings().map((r) => r.id)).toEqual(['a', 'b', 'player']);
  });

  it('computes time gaps from timing loops (+ behind the player, - ahead)', () => {
    const d = makeDirector();
    const s = { a: 0, b: 0, player: 0 };
    d.reset(s);
    // a is 20 m/s faster... run so the gaps settle: a 50, player 40, b 30 m/s
    run(d, s, { a: 50, b: 30, player: 40 }, 20);
    const st = d.getStandings();
    const a = st.find((r) => r.id === 'a')!;
    const b = st.find((r) => r.id === 'b')!;
    const p = st.find((r) => r.id === 'player')!;
    expect(p.position).toBe(2);
    expect(a.gapToPlayer!).toBeLessThan(0);
    expect(b.gapToPlayer!).toBeGreaterThan(0);
    // At b's latest loop (~600 m): b took 20 s, player took 15 s -> b is ~5 s behind.
    expect(b.gapToPlayer!).toBeCloseTo(5, 0);
    expect(a.gapToLeader).toBe(0);
    expect(b.gapToLeader!).toBeGreaterThan(b.gapToPlayer!);
  });

  it('does not run the clock while not racing', () => {
    const d = makeDirector();
    d.reset({ a: 0, b: 0, player: 0 });
    d.update(1, { a: 10, b: 10, player: 10 }, false);
    expect(d.raceTime).toBe(0);
    expect(d.getProgress('a')).toBe(0);
  });

  it('reset() starts a fresh race', () => {
    const d = makeDirector();
    const s = { a: 0, b: 0, player: 0 };
    d.reset(s);
    run(d, s, { a: 60, b: 60, player: 60 }, 55);
    expect(d.isFinished('a')).toBe(true);
    d.reset({ a: L - 7, b: L - 11, player: L - 15 });
    expect(d.isFinished('a')).toBe(false);
    expect(d.raceTime).toBe(0);
    expect(d.getStandings().every((r) => !r.finished && r.finishTime === null)).toBe(true);
  });
});
