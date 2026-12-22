import { FACTORY_PAINTS, GarageState, PRIZES, Prize, STICKER_SLOTS, StickerSlot, lockedPrizes } from './Garage';
import { drawSticker } from './StickerArt';

export interface GarageHudCallbacks {
  onPaint: (id: string) => void;
  onSticker: (slot: StickerSlot, id: string | null) => void;
  onHorn: (id: string) => void;
  /** Look at a sticker place. */
  onSlot: (slot: StickerSlot) => void;
  /** Open one package; the prize is already stored when this returns. */
  onOpenPackage: () => Prize | null;
  onApplyPrize: (id: string) => void;
  onExit: () => void;
}

const SLOT_LABEL: Record<StickerSlot, string> = { doors: 'Ovet', hood: 'Konepelti', roof: 'Katto' };
const HORN_ICON: Record<string, string> = { duck: '🦆', ship: '🚢', train: '🚂', clown: '🤡', cow: '🐄', robot: '🤖' };
const KIND_LABEL: Record<Prize['kind'], string> = { paint: 'Uusi maalaus', sticker: 'Uusi tarra', horn: 'Uusi torvi' };
/** Length of the package shake before the prize pops out (matches the CSS animation). */
const REVEAL_MS = 1200;

function stickerPicture(id: string, px: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = px * 2;
  drawSticker(canvas.getContext('2d')!, id, px * 2);
  return canvas;
}

function prizePicture(p: Prize, px: number): HTMLElement {
  if (p.kind === 'sticker') return stickerPicture(p.id, px);
  const el = document.createElement('span');
  if (p.kind === 'paint') {
    el.className = `garage-paint finish-${p.finish}`;
    el.style.setProperty('--paint', p.hex);
  } else {
    el.className = 'garage-horn';
    el.textContent = HORN_ICON[p.id];
  }
  return el;
}

/** Garage panel: paints, stickers, horns and the surprise packages. */
export class GarageHUD {
  private readonly el: HTMLElement;
  private readonly openBtn: HTMLButtonElement;
  private readonly revealEl: HTMLElement;
  private slot: StickerSlot = 'hood';
  private state: GarageState | null = null;
  private revealTimer: number | null = null;
  private prize: Prize | null = null;

  constructor(root: HTMLElement, private readonly cb: GarageHudCallbacks) {
    this.el = document.createElement('div');
    this.el.className = 'garage-overlay hidden';
    this.el.innerHTML = `
      <div class="garage-title">Oma autotalli</div>
      <div class="hud-panel garage-panel">
        <div class="garage-cols">
          <section><h2>Maalaukset <span class="mono" data-count="paint"></span></h2><div class="garage-tiles" data-tiles="paint"></div></section>
          <section>
            <h2>Tarrat <span class="mono" data-count="sticker"></span></h2>
            <div class="garage-slots">${STICKER_SLOTS.map(
              (s) => `<button type="button" class="garage-slot" data-slot="${s}">${SLOT_LABEL[s]}</button>`
            ).join('')}</div>
            <div class="garage-tiles" data-tiles="sticker"></div>
          </section>
          <section><h2>Torvet <span class="mono" data-count="horn"></span></h2><div class="garage-tiles" data-tiles="horn"></div></section>
        </div>
        <div class="garage-actions">
          <span class="garage-packages" id="garage-packages"></span>
          <button type="button" class="btn-primary garage-big" id="garage-open">🎁 Avaa</button>
          <button type="button" class="garage-big garage-drive" id="garage-exit">Aja</button>
        </div>
      </div>
      <div class="garage-reveal hidden" id="garage-reveal"></div>
    `;
    root.appendChild(this.el);
    this.openBtn = this.el.querySelector('#garage-open')!;
    this.revealEl = this.el.querySelector('#garage-reveal')!;
    this.openBtn.addEventListener('click', () => this.openPackage());
    this.el.querySelector('#garage-exit')!.addEventListener('click', () => this.cb.onExit());
    this.el.querySelectorAll<HTMLElement>('.garage-slot').forEach((b) => {
      b.addEventListener('click', () => {
        this.selectSlot(b.dataset.slot as StickerSlot);
        this.cb.onSlot(this.slot);
      });
    });
  }

  show(state: GarageState): void {
    this.closeReveal();
    this.el.classList.remove('hidden');
    this.update(state);
  }

  hide(): void {
    this.closeReveal();
    this.el.classList.add('hidden');
  }

  update(state: GarageState): void {
    this.state = state;
    const has = (p: Prize) => state.unlocked.includes(p.id);
    const kind = (k: Prize['kind']) => PRIZES.filter((p) => p.kind === k);
    const count = (k: Prize['kind'], got: number, total: number) => {
      this.el.querySelector(`[data-count="${k}"]`)!.textContent = `${got}/${total}`;
    };
    const fill = (k: Prize['kind'], tiles: HTMLElement[]) => {
      this.el.querySelector(`[data-tiles="${k}"]`)!.replaceChildren(...tiles);
    };

    const paints = [...FACTORY_PAINTS.map((p) => ({ kind: 'paint' as const, ...p })), ...kind('paint')];
    const free = (p: Prize) => has(p) || FACTORY_PAINTS.some((f) => f.id === p.id);
    count('paint', paints.filter(free).length, paints.length);
    fill('paint', paints.map((p) => this.tile(p, free(p), state.paint === p.id, () => this.cb.onPaint(p.id))));

    const stickers = kind('sticker');
    count('sticker', stickers.filter(has).length, stickers.length);
    const none = document.createElement('button');
    none.type = 'button';
    none.className = 'garage-tile garage-none' + (state.stickers[this.slot] === null ? ' active' : '');
    none.textContent = 'Ei tarraa';
    none.addEventListener('click', () => this.cb.onSticker(this.slot, null));
    fill('sticker', [
      none,
      ...stickers.map((p) =>
        this.tile(p, has(p), state.stickers[this.slot] === p.id, () => this.cb.onSticker(this.slot, p.id))
      ),
    ]);
    this.el.querySelectorAll<HTMLElement>('.garage-slot').forEach((b) => {
      b.classList.toggle('active', b.dataset.slot === this.slot);
    });

    const horns = kind('horn');
    count('horn', horns.filter(has).length, horns.length);
    fill('horn', horns.map((p) => this.tile(p, has(p), state.horn === p.id, () => this.cb.onHorn(p.id))));

    const done = lockedPrizes(state).length === 0;
    this.el.querySelector('#garage-packages')!.textContent = done
      ? '🏆 Kaikki palkinnot löydetty!'
      : state.packages > 0
      ? `Paketteja avaamatta: ${state.packages}`
      : 'Aja maaliin, niin saat paketin!';
    this.openBtn.classList.toggle('hidden', done);
    this.openBtn.disabled = state.packages < 1;
  }

  private selectSlot(slot: StickerSlot): void {
    this.slot = slot;
    if (this.state) this.update(this.state);
  }

  private tile(p: Prize, found: boolean, active: boolean, onPick: () => void): HTMLElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'garage-tile' + (found ? '' : ' locked') + (active ? ' active' : '');
    b.disabled = !found;
    b.title = found ? p.name : 'Vielä löytämättä';
    b.setAttribute('aria-label', b.title);
    b.append(prizePicture(p, 48));
    if (found) b.addEventListener('click', onPick);
    return b;
  }

  /** Start opening a package. Ignored while one is already on screen, so a double click opens just one. */
  openPackage(): void {
    if (this.prize) return;
    this.prize = this.cb.onOpenPackage();
    if (!this.prize) return;
    this.revealEl.innerHTML = '<div class="garage-gift">🎁</div>';
    this.revealEl.classList.remove('hidden');
    this.revealTimer = window.setTimeout(() => this.showPrize(), REVEAL_MS);
  }

  private showPrize(): void {
    this.revealTimer = null;
    const prize = this.prize;
    if (!prize) return;
    const card = document.createElement('div');
    card.className = 'hud-panel garage-prize';
    card.innerHTML = `<div class="garage-prize-kind">${KIND_LABEL[prize.kind]}</div><div class="garage-prize-pic"></div><div class="garage-prize-name">${prize.name}</div><div class="garage-prize-actions"></div>`;
    card.querySelector('.garage-prize-pic')!.append(prizePicture(prize, 170));
    const actions = card.querySelector('.garage-prize-actions')!;
    const button = (label: string, cls: string, onClick: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `garage-big ${cls}`;
      b.textContent = label;
      b.addEventListener('click', onClick);
      actions.append(b);
    };
    button('Laita autoon', 'btn-primary', () => {
      this.closeReveal();
      if (prize.kind === 'sticker') this.slot = 'hood';
      this.cb.onApplyPrize(prize.id);
    });
    if ((this.state?.packages ?? 0) > 0) {
      button('Avaa seuraava', 'garage-drive', () => {
        this.closeReveal();
        this.openPackage();
      });
    } else {
      button('Myöhemmin', 'garage-drive', () => this.closeReveal());
    }
    this.revealEl.replaceChildren(card);
  }

  private closeReveal(): void {
    if (this.revealTimer !== null) window.clearTimeout(this.revealTimer);
    this.revealTimer = null;
    this.prize = null;
    this.revealEl.classList.add('hidden');
    this.revealEl.replaceChildren();
  }
}
