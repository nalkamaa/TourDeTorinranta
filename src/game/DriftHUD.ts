import type { DriftArenaLayout } from './DriftArena';
import { ZONE_COLORS } from './DriftArenaScene';
import {
  DRIFT_BADGES,
  DRIFT_LEVEL_LABEL,
  DRIFT_RULES,
  DriftAssistLevel,
  DriftEvent,
  DriftProgress,
  DriftRunResult,
  DriftScorer,
  DriftSessionKind,
  STAR_THRESHOLDS,
  ZoneGrade,
} from './DriftScoring';

export interface DriftHudCallbacks {
  onSelectKind: (kind: DriftSessionKind) => void;
  onRetry: () => void;
  onMenu: () => void;
  onOpenGarage: () => void;
}

const GRADE_LABEL: Record<ZoneGrade, string> = { perfect: 'PERFECT', great: 'GREAT', good: 'GOOD', miss: 'MISSED' };

function fmtScore(n: number): string {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');
}

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.ceil(sec));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

function starRow(stars: number, max = 3): string {
  let out = '';
  for (let i = 0; i < max; i++) out += `<span class="drift-star ${i < stars ? 'on' : ''}">★</span>`;
  return out;
}

/** Drift Academy overlay: score, combo, angle meter, zone & clip call-outs, goals, minimap and results. */
export class DriftHUD {
  private readonly hud: HTMLElement;
  private readonly scoreEl: HTMLElement;
  private readonly starsEl: HTMLElement;
  private readonly starFillEl: HTMLElement;
  private readonly starNextEl: HTMLElement;
  private readonly timeEl: HTMLElement;
  private readonly timeLabelEl: HTMLElement;
  private readonly bestEl: HTMLElement;
  private readonly levelEl: HTMLElement;
  private readonly comboEl: HTMLElement;
  private readonly comboPtsEl: HTMLElement;
  private readonly comboMultEl: HTMLElement;
  private readonly comboWordEl: HTMLElement;
  private readonly zoneChipEl: HTMLElement;
  private readonly popupsEl: HTMLElement;
  private readonly goalsEl: HTMLElement;
  private readonly gaugeCtx: CanvasRenderingContext2D;
  private readonly mapCanvas: HTMLCanvasElement;
  private readonly mapCtx: CanvasRenderingContext2D;
  private readonly resultsEl: HTMLElement;
  private readonly resultsBodyEl: HTMLElement;
  private readonly sectionEl: HTMLElement;
  private readonly kindCards = new Map<DriftSessionKind, HTMLButtonElement>();

  private mapPts: Array<{ x: number; y: number; zone: number }> = [];
  private mapClips: Array<{ x: number; y: number; zone: number }> = [];
  private mapXf = { minX: 0, minZ: 0, scale: 1, ox: 0, oy: 0 };
  private shownScore = 0;
  private progress: DriftProgress | null = null;
  private lastGoalsKey = '';
  private gaugeAngle = 0;

  constructor(
    root: HTMLElement,
    layout: DriftArenaLayout,
    private readonly callbacks: DriftHudCallbacks
  ) {
    this.hud = document.createElement('div');
    this.hud.className = 'drift-hud';
    this.hud.innerHTML = `
      <div class="hud-panel drift-score-panel">
        <div class="drift-score-top">
          <span class="lap-title">Drift Score</span>
          <span class="drift-level mono" id="drift-level">Kids Assist</span>
        </div>
        <div class="drift-score mono" id="drift-score">0</div>
        <div class="drift-star-line">
          <span class="drift-stars" id="drift-stars"></span>
          <div class="drift-star-bar"><div class="drift-star-fill" id="drift-star-fill"></div></div>
          <span class="drift-star-next mono" id="drift-star-next"></span>
        </div>
        <div class="drift-score-meta mono">
          <span><span id="drift-time-label">TIME</span> <b id="drift-time">1:30</b></span>
          <span>BEST <b id="drift-best">0</b></span>
        </div>
      </div>
      <div class="drift-combo" id="drift-combo">
        <div class="drift-zone-chip" id="drift-zone-chip"></div>
        <div class="drift-combo-word" id="drift-combo-word">DRIFT!</div>
        <div class="drift-combo-row">
          <span class="drift-combo-pts mono" id="drift-combo-pts">+0</span>
          <span class="drift-combo-mult mono" id="drift-combo-mult">×1</span>
        </div>
      </div>
      <div class="hud-panel drift-gauge-panel">
        <canvas id="drift-gauge" width="220" height="124"></canvas>
      </div>
      <div class="drift-popups" id="drift-popups"></div>
      <div class="hud-panel drift-goals" id="drift-goals"></div>
      <div class="hud-panel drift-map-wrap">
        <div class="minimap-label">Harbour Drift Pad • 5 Zones</div>
        <canvas id="drift-map" width="210" height="150"></canvas>
      </div>
    `;
    root.appendChild(this.hud);

    this.scoreEl = this.hud.querySelector('#drift-score')!;
    this.starsEl = this.hud.querySelector('#drift-stars')!;
    this.starFillEl = this.hud.querySelector('#drift-star-fill')!;
    this.starNextEl = this.hud.querySelector('#drift-star-next')!;
    this.timeEl = this.hud.querySelector('#drift-time')!;
    this.timeLabelEl = this.hud.querySelector('#drift-time-label')!;
    this.bestEl = this.hud.querySelector('#drift-best')!;
    this.levelEl = this.hud.querySelector('#drift-level')!;
    this.comboEl = this.hud.querySelector('#drift-combo')!;
    this.comboPtsEl = this.hud.querySelector('#drift-combo-pts')!;
    this.comboMultEl = this.hud.querySelector('#drift-combo-mult')!;
    this.comboWordEl = this.hud.querySelector('#drift-combo-word')!;
    this.zoneChipEl = this.hud.querySelector('#drift-zone-chip')!;
    this.popupsEl = this.hud.querySelector('#drift-popups')!;
    this.goalsEl = this.hud.querySelector('#drift-goals')!;
    this.gaugeCtx = (this.hud.querySelector('#drift-gauge') as HTMLCanvasElement).getContext('2d')!;
    this.mapCanvas = this.hud.querySelector('#drift-map') as HTMLCanvasElement;
    this.mapCtx = this.mapCanvas.getContext('2d')!;

    // Results screen.
    this.resultsEl = document.createElement('div');
    this.resultsEl.className = 'modal-overlay drift-results hidden';
    this.resultsEl.innerHTML = `
      <div class="hud-panel start-card drift-results-card">
        <div class="start-badge">Oulu Drift Academy • Harbour Pad</div>
        <div id="drift-results-body"></div>
        <button type="button" class="btn-primary finish-package hidden" id="drift-package"></button>
        <div class="start-actions drift-results-actions">
          <button class="btn-primary" id="drift-retry">Try Again ↵</button>
          <button class="hud-btn drift-menu-btn" id="drift-menu">Back to Menu</button>
        </div>
      </div>
    `;
    root.appendChild(this.resultsEl);
    this.resultsBodyEl = this.resultsEl.querySelector('#drift-results-body')!;
    this.resultsEl.querySelector('#drift-package')!.addEventListener('click', () => this.callbacks.onOpenGarage());
    this.resultsEl.querySelector('#drift-retry')!.addEventListener('click', () => {
      this.hideResults();
      this.callbacks.onRetry();
    });
    this.resultsEl.querySelector('#drift-menu')!.addEventListener('click', () => {
      this.hideResults();
      this.callbacks.onMenu();
    });

    // Start-screen section (session type, best scores, badges).
    this.sectionEl = document.createElement('div');
    this.sectionEl.className = 'handling-section drift-section';
    this.sectionEl.innerHTML = `
      <div class="handling-section-label kids-cup-label">
        <span>Drift Academy • Session</span>
        <span class="kids-cup-status mono" id="drift-section-status"></span>
      </div>
      <div class="handling-grid drift-kind-grid">
        <button type="button" class="field-card drift-kind-card" data-kind="challenge">
          <div class="handling-card-top"><span class="handling-card-name">Drift Challenge</span><span class="handling-card-tag mono">90 s</span></div>
          <div class="handling-card-sub">Score big • Earn ★★★ • Beat your best</div>
        </button>
        <button type="button" class="field-card drift-kind-card" data-kind="free">
          <div class="handling-card-top"><span class="handling-card-name">Free Drift</span><span class="handling-card-tag mono">Practice</span></div>
          <div class="handling-card-sub">No clock • Learn the zones</div>
        </button>
      </div>
      <div class="drift-section-best mono" id="drift-section-best"></div>
      <div class="drift-badges" id="drift-section-badges"></div>
      <div class="drift-howto">
        <b>How to drift:</b> build speed, tap <kbd>Space</kbd> (wheel: <kbd>A</kbd>/<kbd>B</kbd>) while turning in,
        then keep the gas on. More gas = more angle, steer into the corner to tighten the line, lift or brake to straighten.
        Points flow while you slide; chain slides for a ×5 combo, swing the rear past glowing posts for CLIP bonuses.
      </div>
    `;
    this.sectionEl.querySelectorAll<HTMLButtonElement>('.drift-kind-card').forEach((card) => {
      const kind = card.dataset.kind as DriftSessionKind;
      this.kindCards.set(kind, card);
      card.addEventListener('click', () => this.callbacks.onSelectKind(kind));
    });

    this.initMap(layout);
  }

  /** The start-screen section, to be mounted in the start card by the main HUD. */
  get section(): HTMLElement {
    return this.sectionEl;
  }

  setVisible(visible: boolean): void {
    this.hud.classList.toggle('visible', visible);
    if (!visible) this.popupsEl.innerHTML = '';
  }

  /** Refresh the start-screen section with saved bests, stars and badges. */
  setProgress(progress: DriftProgress, level: DriftAssistLevel): void {
    this.progress = progress;
    this.kindCards.forEach((card, kind) => card.classList.toggle('active', kind === progress.kind));
    const best = progress.best[level];
    (this.sectionEl.querySelector('#drift-section-status') as HTMLElement).textContent =
      `${DRIFT_LEVEL_LABEL[level]} ${'★'.repeat(progress.stars[level])}${'☆'.repeat(3 - progress.stars[level])}`;
    (this.sectionEl.querySelector('#drift-section-best') as HTMLElement).innerHTML =
      `Best (${DRIFT_LEVEL_LABEL[level]}): <b>${best > 0 ? fmtScore(best) : '—'}</b> &nbsp;•&nbsp; Stars at ${STAR_THRESHOLDS[level]
        .map((t) => fmtScore(t))
        .join(' / ')} &nbsp;•&nbsp; Assist follows Driving Assist above`;
    (this.sectionEl.querySelector('#drift-section-badges') as HTMLElement).innerHTML = DRIFT_BADGES.map((b) => {
      const got = progress.badges.includes(b.id);
      return `<span class="drift-badge ${got ? 'got' : ''}" title="${b.desc}">${b.icon} ${b.name}</span>`;
    }).join('');
  }

  /** New session: reset counters and goal list. */
  begin(scorer: DriftScorer): void {
    this.shownScore = 0;
    this.lastGoalsKey = '';
    this.popupsEl.innerHTML = '';
    this.levelEl.textContent = DRIFT_LEVEL_LABEL[scorer.level];
    this.timeLabelEl.textContent = scorer.kind === 'challenge' ? 'TIME' : 'FREE DRIFT';
    this.hud.classList.toggle('free', scorer.kind === 'free');
    this.hideResults();
  }

  private popup(text: string, cls: string): void {
    const el = document.createElement('div');
    el.className = `drift-popup ${cls}`;
    el.textContent = text;
    this.popupsEl.prepend(el);
    while (this.popupsEl.children.length > 4) this.popupsEl.lastElementChild?.remove();
    window.setTimeout(() => el.classList.add('fade'), 1500);
    window.setTimeout(() => el.remove(), 2100);
  }

  /** Turn scorer events into call-outs. */
  handleEvents(events: DriftEvent[]): void {
    for (const e of events) {
      switch (e.type) {
        case 'clip':
          this.popup(`🎯 CLIP! +${fmtScore(e.points)}`, 'clip');
          break;
        case 'multiplier':
          if (e.value >= 2) this.popup(`🔥 COMBO ×${e.value}`, 'mult');
          break;
        case 'zone-enter':
          this.popup(`ZONE ${e.zone.id + 1} • ${e.zone.name.toUpperCase()}`, `zone zone-${e.zone.id}`);
          break;
        case 'zone-exit':
          if (e.grade !== 'miss') this.popup(`${e.grade === 'perfect' ? '💎 ' : ''}${GRADE_LABEL[e.grade]} ZONE +${e.bonus}`, `grade ${e.grade}`);
          else this.popup('ZONE MISSED — slide through it!', 'grade miss');
          break;
        case 'chain-banked':
          this.popup(`✔ +${fmtScore(e.points)}`, 'bank');
          break;
        case 'chain-lost':
          this.popup(e.reason === 'wall' ? `💥 WALL! Combo lost (−${fmtScore(e.points)})` : `🌀 SPIN! Combo lost`, 'lost');
          break;
        case 'combo-reset':
          this.popup(e.reason === 'wall' ? `💥 Bonk! +${fmtScore(e.banked)} saved` : `🌀 Spin! +${fmtScore(e.banked)} saved`, 'lost soft');
          break;
        default:
          break;
      }
    }
  }

  update(scorer: DriftScorer, dt: number, best: number, carX: number, carZ: number, carYaw: number, slipDeg: number): void {
    // Score counts up smoothly so banked chains feel like a payout.
    const target = scorer.liveScore;
    this.shownScore += (target - this.shownScore) * Math.min(1, dt * 10);
    if (Math.abs(target - this.shownScore) < 1) this.shownScore = target;
    this.scoreEl.textContent = fmtScore(this.shownScore);

    const banked = Math.round(scorer.total);
    const t = STAR_THRESHOLDS[scorer.level];
    const stars = scorer.stars;
    this.starsEl.innerHTML = starRow(stars);
    const lo = stars === 0 ? 0 : t[stars - 1];
    const hi = stars >= 3 ? t[2] : t[stars];
    this.starFillEl.style.width = `${stars >= 3 ? 100 : Math.min(100, ((banked - lo) / Math.max(1, hi - lo)) * 100)}%`;
    this.starNextEl.textContent = stars >= 3 ? 'MAX' : fmtScore(hi);
    this.timeEl.textContent = scorer.kind === 'challenge' ? fmtClock(scorer.timeLeft) : '∞';
    this.timeEl.classList.toggle('low', scorer.kind === 'challenge' && scorer.timeLeft < 10);
    this.bestEl.textContent = best > 0 ? fmtScore(Math.max(best, 0)) : '—';

    // Combo panel.
    const showCombo = scorer.chainRaw > 0;
    this.comboEl.classList.toggle('visible', showCombo);
    if (showCombo) {
      this.comboPtsEl.textContent = `+${fmtScore(scorer.chainPoints)}`;
      this.comboMultEl.textContent = `×${scorer.multiplier}`;
      this.comboMultEl.className = `drift-combo-mult mono m${scorer.multiplier}`;
      const a = scorer.angleDeg;
      this.comboWordEl.textContent = !scorer.drifting
        ? 'KEEP IT GOING…'
        : a > 50
        ? 'INSANE ANGLE!'
        : a > 35
        ? 'HUGE DRIFT!'
        : a > 22
        ? 'NICE DRIFT!'
        : 'DRIFT!';
    }
    const zone = scorer.activeZone;
    this.zoneChipEl.classList.toggle('visible', zone !== null);
    if (zone) {
      this.zoneChipEl.textContent = `ZONE ${zone.id + 1} • ${zone.short.toUpperCase()} • ×${DRIFT_RULES.zoneMultiplier}`;
      this.zoneChipEl.style.borderColor = ZONE_COLORS[zone.id];
      this.zoneChipEl.style.color = ZONE_COLORS[zone.id];
    }

    this.gaugeAngle += (slipDeg - this.gaugeAngle) * Math.min(1, dt * 14);
    this.drawGauge(this.gaugeAngle, scorer.drifting);
    this.renderGoals(scorer);
    this.drawMap(carX, carZ, carYaw);
  }

  private renderGoals(scorer: DriftScorer): void {
    const st = scorer.stats;
    const earnedNow = new Set<string>();
    if (st.longestDriftSec >= 1.5) earnedNow.add('first-drift');
    if (st.longestDriftSec >= 5) earnedNow.add('long-drift');
    if (st.clipsHit >= 5) earnedNow.add('clip-hunter');
    if (st.maxMultiplier >= DRIFT_RULES.maxMultiplier) earnedNow.add('combo-king');
    if (st.perfectZones > 0) earnedNow.add('perfect-zone');
    const owned = new Set(this.progress?.badges ?? []);
    const live = DRIFT_BADGES.filter((b) => b.id !== 'clean-run' && b.id !== 'three-stars');
    const key = live.map((b) => `${b.id}:${earnedNow.has(b.id) ? 1 : 0}`).join('|') + `|${st.clipsHit}|${Math.floor(st.longestDriftSec)}`;
    if (key === this.lastGoalsKey) return;
    this.lastGoalsKey = key;
    const progressText: Record<string, string> = {
      'first-drift': `${Math.min(1.5, st.longestDriftSec).toFixed(1)} / 1.5 s`,
      'long-drift': `${Math.min(5, st.longestDriftSec).toFixed(1)} / 5 s`,
      'clip-hunter': `${Math.min(5, st.clipsHit)} / 5`,
      'combo-king': `×${st.maxMultiplier} / ×5`,
      'perfect-zone': st.perfectZones > 0 ? 'done' : '0 / 1',
    };
    this.goalsEl.innerHTML =
      `<div class="lap-title">Goals</div>` +
      live
        .map((b) => {
          const done = earnedNow.has(b.id);
          const cls = done ? (owned.has(b.id) ? 'done' : 'done new') : '';
          return `<div class="drift-goal ${cls}"><span class="drift-goal-icon">${done ? '✔' : b.icon}</span><span class="drift-goal-name">${b.name}</span><span class="drift-goal-prog mono">${progressText[b.id]}</span></div>`;
        })
        .join('');
  }

  private drawGauge(signedDeg: number, drifting: boolean): void {
    const ctx = this.gaugeCtx;
    const w = 220;
    const h = 124;
    ctx.clearRect(0, 0, w, h);
    const cx = w / 2;
    const cy = 108;
    const r = 88;
    // Bands: 0-12 grey, 12-25 amber, 25-50 green (sweet spot), 50-75 orange, 75-90 red. Mirrored both ways.
    const bands: Array<[number, number, string]> = [
      [0, 12, 'rgba(255,255,255,0.14)'],
      [12, 25, '#ffae42'],
      [25, 50, '#52d67a'],
      [50, 75, '#ff8a3d'],
      [75, 90, '#ff4d4d'],
    ];
    ctx.lineWidth = 12;
    for (const sign of [-1, 1]) {
      for (const [a0, a1, col] of bands) {
        ctx.strokeStyle = col;
        ctx.globalAlpha = col.startsWith('rgba') ? 1 : 0.85;
        ctx.beginPath();
        const s0 = -Math.PI / 2 + sign * (a0 * Math.PI) / 180;
        const s1 = -Math.PI / 2 + sign * (a1 * Math.PI) / 180;
        ctx.arc(cx, cy, r, Math.min(s0, s1), Math.max(s0, s1));
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    // Needle: slip angle; drifting to the right swings it right.
    const a = Math.max(-90, Math.min(90, -signedDeg));
    const ang = -Math.PI / 2 + (a * Math.PI) / 180;
    ctx.strokeStyle = drifting ? '#ffffff' : 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(ang) * (r - 4), cy + Math.sin(ang) * (r - 4));
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(cx, cy, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.textAlign = 'center';
    ctx.fillStyle = drifting ? '#fff4e2' : '#aeb6c7';
    ctx.font = '800 26px "JetBrains Mono", monospace';
    ctx.fillText(`${Math.round(Math.abs(signedDeg))}°`, cx, cy - 30);
    ctx.font = '700 10px "Inter", sans-serif';
    ctx.fillStyle = '#ffae42';
    ctx.fillText('DRIFT ANGLE', cx, cy - 12);
  }

  private initMap(layout: DriftArenaLayout): void {
    const pts = layout.meta.points;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.pos[0]);
      maxX = Math.max(maxX, p.pos[0]);
      minZ = Math.min(minZ, p.pos[2]);
      maxZ = Math.max(maxZ, p.pos[2]);
    }
    const pad = 16;
    const w = this.mapCanvas.width;
    const h = this.mapCanvas.height;
    const scale = Math.min((w - pad * 2) / (maxX - minX), (h - pad * 2) / (maxZ - minZ));
    this.mapXf = {
      minX,
      minZ,
      scale,
      ox: (w - (maxX - minX) * scale) / 2,
      oy: (h - (maxZ - minZ) * scale) / 2,
    };
    this.mapPts = pts.map((p) => ({
      ...this.toMap(p.pos[0], p.pos[2]),
      zone: layout.zones.find((z) => p.s >= z.sStart && p.s < z.sEnd)?.id ?? -1,
    }));
    this.mapClips = layout.clips.map((c) => ({ ...this.toMap(c.x, c.z), zone: c.zone }));
  }

  private toMap(x: number, z: number): { x: number; y: number } {
    const m = this.mapXf;
    return { x: m.ox + (x - m.minX) * m.scale, y: m.oy + (z - m.minZ) * m.scale };
  }

  private drawMap(carX: number, carZ: number, carYaw: number): void {
    const ctx = this.mapCtx;
    const w = this.mapCanvas.width;
    const h = this.mapCanvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 9;
    ctx.beginPath();
    this.mapPts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
    ctx.stroke();
    ctx.lineWidth = 4;
    for (let i = 0; i < this.mapPts.length; i++) {
      const a = this.mapPts[i];
      const b = this.mapPts[(i + 1) % this.mapPts.length];
      ctx.strokeStyle = a.zone >= 0 ? ZONE_COLORS[a.zone] : 'rgba(255,244,226,0.75)';
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    for (const c of this.mapClips) {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(c.x, c.y, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
    const s = this.mapPts[0];
    ctx.fillStyle = '#ff7a1a';
    ctx.fillRect(s.x - 3, s.y - 3, 6, 6);
    const car = this.toMap(carX, carZ);
    ctx.save();
    ctx.translate(car.x, car.y);
    ctx.rotate(-carYaw);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#ff5e4d';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, -7);
    ctx.lineTo(5, 5);
    ctx.lineTo(-5, 5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  showResults(scorer: DriftScorer, result: DriftRunResult | null): void {
    const st = scorer.stats;
    const score = Math.round(scorer.total);
    const level = scorer.level;
    const t = STAR_THRESHOLDS[level];
    const stars = scorer.stars;
    const challenge = scorer.kind === 'challenge';
    const headline = !challenge
      ? 'Free Drift session'
      : stars === 3
      ? '🏆 Drift Master! Three stars!'
      : stars === 2
      ? '🔥 Great drifting!'
      : stars === 1
      ? '⭐ First star earned!'
      : 'Time! Keep practising';
    const next = stars < 3 ? `Next star at <b>${fmtScore(t[stars])}</b> points.` : 'All stars collected — chase your best!';
    const grades = { perfect: 0, great: 0, good: 0, miss: 0 } as Record<ZoneGrade, number>;
    for (const g of st.zoneGrades) grades[g]++;
    const tip =
      st.longestDriftSec < 1.5
        ? 'Tip: get to 50+ km/h, tap the handbrake as you turn in, then hold the gas to keep sliding.'
        : st.wallHits >= 4
        ? 'Tip: running wide into the wall? Ease off the gas a little — less gas = less angle and a tighter line.'
        : st.clipsHit < 3
        ? 'Tip: swing the rear of the car close to the glowing posts and cones for CLIP bonuses (+1 combo).'
        : st.maxMultiplier < 5
        ? 'Tip: link the zones without straightening up — the combo climbs every 2 s of sliding.'
        : 'Tip: the double-apex final bend is worth ×2 the whole way if you hold the slide through both apexes.';
    const newBadges = result?.newBadges ?? [];
    const badgeHtml = newBadges.length
      ? `<div class="drift-results-badges">${newBadges
          .map((id) => {
            const b = DRIFT_BADGES.find((x) => x.id === id)!;
            return `<span class="drift-badge got new">${b.icon} ${b.name}</span>`;
          })
          .join('')}</div>`
      : '';
    this.resultsBodyEl.innerHTML = `
      <h1 class="start-title">${headline}</h1>
      ${challenge ? `<div class="drift-results-stars">${starRow(stars)}</div>` : ''}
      <div class="drift-results-score mono">${fmtScore(score)}</div>
      ${
        challenge
          ? result?.newBest
            ? `<div class="drift-newbest">NEW BEST! ${result.previousBest > 0 ? `(was ${fmtScore(result.previousBest)})` : ''}</div>`
            : `<div class="drift-results-sub">Best ${fmtScore(result?.progress.best[level] ?? 0)} • ${DRIFT_LEVEL_LABEL[level]}</div>`
          : `<div class="drift-results-sub">${DRIFT_LEVEL_LABEL[level]} • practice runs don't count for stars</div>`
      }
      <div class="route-stats drift-results-stats">
        <div class="stat-tile"><div class="stat-label">Longest drift</div><div class="stat-val mono">${st.longestDriftSec.toFixed(1)} s</div></div>
        <div class="stat-tile"><div class="stat-label">Best combo</div><div class="stat-val mono">${fmtScore(st.bestChain)}</div></div>
        <div class="stat-tile"><div class="stat-label">Top multiplier</div><div class="stat-val mono">×${st.maxMultiplier}</div></div>
        <div class="stat-tile"><div class="stat-label">Clips</div><div class="stat-val mono">${st.clipsHit}</div></div>
        <div class="stat-tile"><div class="stat-label">Zones</div><div class="stat-val mono">💎${grades.perfect} 🔥${grades.great} 👍${grades.good}</div></div>
        <div class="stat-tile"><div class="stat-label">Wall hits</div><div class="stat-val mono">${st.wallHits}</div></div>
      </div>
      ${badgeHtml}
      <p class="start-desc drift-results-next">${challenge ? next : ''} ${tip}</p>
    `;
    this.resultsEl.classList.remove('hidden');
  }

  /** Offer the packages just won on the results screen (0 hides the button). */
  setFinishPackages(count: number): void {
    const el = this.resultsEl.querySelector<HTMLElement>('#drift-package')!;
    el.textContent = count > 1 ? `🎁 Avaa paketti (${count})` : '🎁 Avaa paketti';
    el.classList.toggle('hidden', count < 1);
  }

  hideResults(): void {
    this.resultsEl.classList.add('hidden');
  }

  get resultsVisible(): boolean {
    return !this.resultsEl.classList.contains('hidden');
  }
}
