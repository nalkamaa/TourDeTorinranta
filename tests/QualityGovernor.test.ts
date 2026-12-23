import { describe, expect, it } from 'vitest';
import { QUALITY_LEVELS, QualityGovernor } from '../src/game/render/QualityGovernor';

const run = (g: QualityGovernor, fps: number, seconds: number) => {
  for (let i = 0; i < fps * seconds; i++) g.sample(1 / fps);
};

describe('QualityGovernor', () => {
  it('leaves the picture alone at 60 fps', () => {
    const g = new QualityGovernor();
    run(g, 60, 60);
    expect(g.level).toBe(0);
  });

  it('steps down while the game is slow and settles once it is smooth', () => {
    const g = new QualityGovernor();
    run(g, 35, 5);
    expect(g.level).toBe(1);
    run(g, 60, 60);
    expect(g.level).toBe(1);
  });

  it('stops at the lightest level', () => {
    const g = new QualityGovernor();
    run(g, 20, 120);
    expect(g.level).toBe(QUALITY_LEVELS.length - 1);
  });

  it('ignores a single hitch and a hidden tab', () => {
    const g = new QualityGovernor();
    run(g, 40, 2.5);
    g.sample(5);
    run(g, 60, 10);
    expect(g.level).toBe(0);
  });
});
