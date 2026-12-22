import type { KidsCupProgress } from './KidsCup';

/**
 * My Garage: every finished run brings a surprise package holding one random prize the player does
 * not have yet (a paint, a sticker or a horn). Prizes only change how the car looks and sounds.
 * Pure rules and save format; the garage screen lives in GarageScene / GarageHUD.
 */
export type PaintFinish = 'gloss' | 'metallic' | 'matte' | 'pearl' | 'aurora';

export interface CarPaint {
  id: string;
  name: string;
  hex: string;
  finish: PaintFinish;
}

export type StickerSlot = 'doors' | 'hood' | 'roof';
export const STICKER_SLOTS: StickerSlot[] = ['doors', 'hood', 'roof'];

export type Prize =
  | ({ kind: 'paint' } & CarPaint)
  | { kind: 'sticker'; id: string; name: string }
  | { kind: 'horn'; id: string; name: string };

export interface GarageState {
  /** Ids of the prizes found so far. */
  unlocked: string[];
  /** Packages waiting to be opened. */
  packages: number;
  paint: string;
  stickers: Record<StickerSlot, string | null>;
  horn: string | null;
  /** True once the packages for earlier Kids Cup wins have been given. */
  seeded: boolean;
}

export type FinishedRun =
  | { kind: 'race'; position: number; rivals: number }
  | { kind: 'drift'; score: number; stars: number };

export const GARAGE_STORAGE_KEY = 'oulu_garage';

/** Always available. Same colours as PORSCHE_PAINTS. */
export const FACTORY_PAINTS: CarPaint[] = [
  { id: 'guards-red', name: 'Guards Red', hex: '#c40c26', finish: 'gloss' },
  { id: 'gt-silver', name: 'GT Silver', hex: '#a6acb5', finish: 'gloss' },
  { id: 'gentian-blue', name: 'Gentian Blue', hex: '#14387d', finish: 'gloss' },
  { id: 'racing-yellow', name: 'Racing Yellow', hex: '#f2c118', finish: 'gloss' },
];

export const PRIZES: Prize[] = [
  { kind: 'paint', id: 'gold', name: 'Kulta', hex: '#d4a017', finish: 'metallic' },
  { kind: 'paint', id: 'pink', name: 'Pinkki', hex: '#ff4fa3', finish: 'gloss' },
  { kind: 'paint', id: 'turquoise', name: 'Turkoosi', hex: '#12c9b5', finish: 'gloss' },
  { kind: 'paint', id: 'lime', name: 'Limenvihreä', hex: '#8fe01a', finish: 'gloss' },
  { kind: 'paint', id: 'purple', name: 'Violetti', hex: '#6a1fc2', finish: 'gloss' },
  { kind: 'paint', id: 'matte-black', name: 'Mattamusta', hex: '#17181b', finish: 'matte' },
  { kind: 'paint', id: 'pearl-white', name: 'Helmenvalkoinen', hex: '#f4f1ea', finish: 'pearl' },
  { kind: 'paint', id: 'aurora', name: 'Revontuli', hex: '#1fbf8f', finish: 'aurora' },
  { kind: 'sticker', id: 'bolt', name: 'Salama' },
  { kind: 'sticker', id: 'star', name: 'Tähti' },
  { kind: 'sticker', id: 'flames', name: 'Liekit' },
  { kind: 'sticker', id: 'stripes', name: 'Kilparaidat' },
  { kind: 'sticker', id: 'heart', name: 'Sydän' },
  { kind: 'sticker', id: 'snowflake', name: 'Lumihiutale' },
  { kind: 'sticker', id: 'reindeer', name: 'Poro' },
  { kind: 'sticker', id: 'shark', name: 'Hai' },
  { kind: 'sticker', id: 'dragon', name: 'Lohikäärme' },
  { kind: 'sticker', id: 'seven', name: 'Numero 7' },
  { kind: 'horn', id: 'duck', name: 'Ankka' },
  { kind: 'horn', id: 'ship', name: 'Laiva' },
  { kind: 'horn', id: 'train', name: 'Juna' },
  { kind: 'horn', id: 'clown', name: 'Klovni' },
  { kind: 'horn', id: 'cow', name: 'Lehmä' },
  { kind: 'horn', id: 'robot', name: 'Robotti' },
];

export function freshGarage(): GarageState {
  return {
    unlocked: [],
    packages: 0,
    paint: FACTORY_PAINTS[0].id,
    stickers: { doors: null, hood: null, roof: null },
    horn: null,
    seeded: false,
  };
}

function owns(s: GarageState, kind: Prize['kind'], id: unknown): id is string {
  return typeof id === 'string' && s.unlocked.includes(id) && PRIZES.some((p) => p.kind === kind && p.id === id);
}

/** Read a save; anything malformed, unknown or still locked falls back to the fresh garage's value. */
export function parseGarage(raw: string | null): GarageState {
  let data: Partial<GarageState> | null = null;
  try {
    data = raw ? (JSON.parse(raw) as Partial<GarageState> | null) : null;
  } catch {
    // Corrupt storage: start over.
  }
  let s = freshGarage();
  if (!data || typeof data !== 'object') return s;
  const saved = data.unlocked;
  if (Array.isArray(saved)) s.unlocked = [...new Set(saved)].filter((id) => PRIZES.some((p) => p.id === id));
  if (typeof data.packages === 'number' && Number.isFinite(data.packages)) {
    s = awardPackages(s, Math.max(0, Math.floor(data.packages)));
  }
  if (typeof data.paint === 'string') s = selectPaint(s, data.paint);
  for (const slot of STICKER_SLOTS) {
    const id = data.stickers?.[slot];
    if (typeof id === 'string') s = selectSticker(s, slot, id);
  }
  if (typeof data.horn === 'string') s = selectHorn(s, data.horn);
  s.seeded = data.seeded === true;
  return s;
}

export function serializeGarage(s: GarageState): string {
  return JSON.stringify(s);
}

export function lockedPrizes(s: GarageState): Prize[] {
  return PRIZES.filter((p) => !s.unlocked.includes(p.id));
}

/** Packages for a run driven to the end: one, or two for a win (P1 against rivals, three drift stars). */
export function packagesFor(run: FinishedRun): number {
  if (run.kind === 'race') return run.position === 1 && run.rivals > 0 ? 2 : 1;
  if (run.score <= 0) return 0;
  return run.stars >= 3 ? 2 : 1;
}

/** Add packages, never more than there are prizes left to find. */
export function awardPackages(s: GarageState, count: number): GarageState {
  return { ...s, packages: Math.min(s.packages + count, lockedPrizes(s).length) };
}

/** Once: a package for every Kids Cup level won before the garage existed. */
export function seedFromKidsCup(s: GarageState, p: KidsCupProgress): GarageState {
  if (s.seeded) return s;
  return { ...awardPackages(s, p.best.filter((b) => b === 1).length), seeded: true };
}

/** Open one package. `rnd` (0..1) picks evenly among the prizes still locked. */
export function openPackage(s: GarageState, rnd: number): { state: GarageState; prize: Prize | null } {
  const locked = lockedPrizes(s);
  if (s.packages < 1 || locked.length === 0) return { state: s, prize: null };
  const prize = locked[Math.min(locked.length - 1, Math.floor(rnd * locked.length))];
  return { state: { ...s, unlocked: [...s.unlocked, prize.id], packages: s.packages - 1 }, prize };
}

export function getPaint(id: string): CarPaint {
  const prize = PRIZES.find((p) => p.id === id);
  if (prize?.kind === 'paint') return prize;
  return FACTORY_PAINTS.find((p) => p.id === id) ?? FACTORY_PAINTS[0];
}

export function selectPaint(s: GarageState, id: string): GarageState {
  const allowed = FACTORY_PAINTS.some((p) => p.id === id) || owns(s, 'paint', id);
  return allowed ? { ...s, paint: id } : s;
}

export function selectSticker(s: GarageState, slot: StickerSlot, id: string | null): GarageState {
  if (id !== null && !owns(s, 'sticker', id)) return s;
  return { ...s, stickers: { ...s.stickers, [slot]: id } };
}

export function selectHorn(s: GarageState, id: string): GarageState {
  return owns(s, 'horn', id) ? { ...s, horn: id } : s;
}

/** Put a found prize on the car; a new sticker goes on the hood. */
export function applyPrize(s: GarageState, id: string): GarageState {
  const kind = PRIZES.find((p) => p.id === id)?.kind;
  if (kind === 'paint') return selectPaint(s, id);
  if (kind === 'sticker') return selectSticker(s, 'hood', id);
  if (kind === 'horn') return selectHorn(s, id);
  return s;
}
