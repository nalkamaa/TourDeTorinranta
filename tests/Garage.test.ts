import { describe, expect, it } from 'vitest';
import {
  FACTORY_PAINTS,
  FinishedRun,
  PRIZES,
  applyPrize,
  awardPackages,
  freshGarage,
  getPaint,
  lockedPrizes,
  openPackage,
  packagesFor,
  parseGarage,
  seedFromKidsCup,
  selectHorn,
  selectPaint,
  selectSticker,
  serializeGarage,
} from '../src/game/Garage';
import { freshKidsProgress } from '../src/game/KidsCup';

describe('Garage', () => {
  const all = () => awardPackages(freshGarage(), 24);

  it('has 8 paints, 10 stickers and 6 horns with unique ids', () => {
    const n = (k: string) => PRIZES.filter((p) => p.kind === k).length;
    expect([n('paint'), n('sticker'), n('horn')]).toEqual([8, 10, 6]);
    expect(new Set([...PRIZES, ...FACTORY_PAINTS].map((p) => p.id)).size).toBe(28);
  });
  it.each([
    [{ kind: 'race', position: 4, rivals: 3 }, 1],
    [{ kind: 'race', position: 1, rivals: 3 }, 2],
    [{ kind: 'race', position: 1, rivals: 0 }, 1], // solo run
    [{ kind: 'drift', score: 0, stars: 0 }, 0],
    [{ kind: 'drift', score: 1, stars: 0 }, 1],
    [{ kind: 'drift', score: 60000, stars: 3 }, 2],
  ] as Array<[FinishedRun, number]>)('packages for %j', (run, n) => expect(packagesFor(run)).toBe(n));
  it('never repeats a prize and finds all 24', () => {
    let s = all(); const got: string[] = [];
    for (let i = 0; i < 24; i++) { const r = openPackage(s, (i * 0.37) % 1); s = r.state; got.push(r.prize!.id); }
    expect(new Set(got).size).toBe(24);
    expect(lockedPrizes(s)).toEqual([]);
    expect(awardPackages(s, 2).packages).toBe(0);
  });
  it('picks evenly: rnd maps straight to the locked list', () => {
    expect(openPackage(all(), 0).prize!.id).toBe(PRIZES[0].id);
    expect(openPackage(all(), 0.9999).prize!.id).toBe(PRIZES[23].id);
    expect(openPackage(all(), 1).prize!.id).toBe(PRIZES[23].id);
  });
  it('drops packages beyond the prizes left', () => expect(awardPackages(freshGarage(), 30).packages).toBe(24));
  it('opening without packages changes nothing', () => {
    const s = freshGarage(); expect(openPackage(s, 0.5)).toEqual({ state: s, prize: null });
  });
  it('gives one package per Kids Cup level already won, once', () => {
    const p = { ...freshKidsProgress(), best: [1, 1, 2, null, null] };
    const s = seedFromKidsCup(freshGarage(), p);
    expect([s.packages, s.seeded]).toEqual([2, true]);
    expect(seedFromKidsCup(s, p).packages).toBe(2);
  });
  it('refuses locked choices', () => {
    const s = freshGarage();
    expect(selectPaint(s, 'gold')).toEqual(s);
    expect(selectSticker(s, 'roof', 'bolt')).toEqual(s);
    expect(selectHorn(s, 'duck')).toEqual(s);
  });
  it('allows one sticker in many slots, clearing a slot, and puts a new sticker on the hood', () => {
    let s = applyPrize({ ...freshGarage(), unlocked: ['bolt'] }, 'bolt');
    s = selectSticker(s, 'roof', 'bolt');
    expect(s.stickers).toEqual({ doors: null, hood: 'bolt', roof: 'bolt' });
    expect(selectSticker(s, 'hood', null).stickers.hood).toBeNull();
  });
  it.each([null, '', '{', '[]', '{"packages":-3,"unlocked":["nope"],"paint":"gold"}'])('survives bad save %j', (raw) =>
    expect(parseGarage(raw)).toEqual(freshGarage()));
  it('round-trips a save', () => {
    const s = applyPrize(openPackage(all(), 0).state, PRIZES[0].id);
    expect(parseGarage(serializeGarage(s))).toEqual(s);
  });

  it('keeps the order prizes were found in, without duplicates', () => {
    const raw = JSON.stringify({ ...freshGarage(), unlocked: ['duck', 'flames', 'duck', 'nope'] });
    expect(parseGarage(raw).unlocked).toEqual(['duck', 'flames']);
  });

  it('falls back to Guards Red for an unknown paint', () => expect(getPaint('nope').id).toBe('guards-red'));
});
