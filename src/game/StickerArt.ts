/**
 * Garage sticker pictures, drawn as vector shapes on a 100 x 100 grid. Every shape has a white
 * cut-out border, so it reads on any paint colour.
 */
type Ctx = CanvasRenderingContext2D;

const INK = '#1b1e26';

function poly(points: number[][]): Path2D {
  const p = new Path2D();
  points.forEach(([x, y], i) => (i === 0 ? p.moveTo(x, y) : p.lineTo(x, y)));
  p.closePath();
  return p;
}

function ellipse(x: number, y: number, rx: number, ry: number, rot = 0): Path2D {
  const p = new Path2D();
  p.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
  return p;
}

/** White vinyl border around the whole silhouette; call before drawing the picture itself. */
function border(c: Ctx, shapes: Path2D[], width = 8): void {
  c.strokeStyle = '#ffffff';
  c.fillStyle = '#ffffff';
  c.lineWidth = width;
  for (const s of shapes) {
    c.stroke(s);
    c.fill(s);
  }
}

function shape(c: Ctx, p: Path2D, fill: string | CanvasGradient, line = 2.5): void {
  c.fillStyle = fill;
  c.fill(p);
  if (line > 0) {
    c.strokeStyle = INK;
    c.lineWidth = line;
    c.stroke(p);
  }
}

function vertical(c: Ctx, top: string, bottom: string): CanvasGradient {
  const g = c.createLinearGradient(0, 5, 0, 95);
  g.addColorStop(0, top);
  g.addColorStop(1, bottom);
  return g;
}

function eye(c: Ctx, x: number, y: number, r: number): void {
  shape(c, ellipse(x, y, r, r), '#ffffff', 1.5);
  shape(c, ellipse(x, y + r * 0.1, r * 0.55, r * 0.55), INK, 0);
  shape(c, ellipse(x - r * 0.2, y - r * 0.2, r * 0.2, r * 0.2), '#ffffff', 0);
}

const ART: Record<string, (c: Ctx) => void> = {
  bolt(c) {
    const p = poly([[62, 6], [20, 56], [45, 56], [34, 94], [80, 40], [54, 40]]);
    border(c, [p], 10);
    shape(c, p, vertical(c, '#fff04a', '#ffae00'), 3.5);
  },
  star(c) {
    const pts = Array.from({ length: 10 }, (_, i) => {
      const r = i % 2 ? 19 : 43;
      const a = (i * Math.PI) / 5 - Math.PI / 2;
      return [50 + r * Math.cos(a), 53 + r * Math.sin(a)];
    });
    const p = poly(pts);
    border(c, [p], 10);
    shape(c, p, vertical(c, '#ffe95c', '#ff9d1c'), 3.5);
    for (const x of [43, 57]) shape(c, ellipse(x, 49, 2.8, 4.6), INK, 0);
    const smile = new Path2D();
    smile.arc(50, 56, 8, 0.15 * Math.PI, 0.85 * Math.PI);
    c.strokeStyle = INK;
    c.lineWidth = 3;
    c.stroke(smile);
  },
  flames(c) {
    const outer = new Path2D(
      'M50 94 C22 94 10 76 14 56 C17 42 26 38 26 24 C36 30 38 40 37 48 C46 38 50 24 46 6 C64 16 70 34 67 50 C72 46 75 40 75 32 C88 46 91 60 87 72 C82 88 68 94 50 94 Z'
    );
    const inner = new Path2D('M50 90 C34 90 27 78 30 66 C33 57 40 54 42 46 C50 52 51 58 50 64 C56 60 59 54 58 46 C70 56 74 66 71 76 C68 86 60 90 50 90 Z');
    const core = new Path2D('M50 88 C42 88 38 82 40 75 C42 70 47 68 49 62 C57 68 61 74 60 80 C59 85 55 88 50 88 Z');
    border(c, [outer], 9);
    shape(c, outer, vertical(c, '#ff5a1f', '#e0201b'), 3);
    shape(c, inner, '#ffa51f', 0);
    shape(c, core, '#fff07a', 0);
  },
  stripes(c) {
    const bands = [0, 1, 2].map((i) => {
      const x = 8 + i * 25;
      return poly([[x + 24, 10], [x + 40, 10], [x + 16, 90], [x, 90]]);
    });
    border(c, bands, 7);
    ['#1b1e26', '#e3182d', '#1b1e26'].forEach((col, i) => shape(c, bands[i], col, 0));
  },
  heart(c) {
    const p = new Path2D('M50 90 C14 62 6 44 10 28 C15 10 40 8 50 28 C60 8 85 10 90 28 C94 44 86 62 50 90 Z');
    border(c, [p], 10);
    shape(c, p, vertical(c, '#ff5f8f', '#e0123f'), 3.5);
    shape(c, ellipse(28, 30, 9, 5.5, -0.7), 'rgba(255,255,255,0.75)', 0);
  },
  snowflake(c) {
    const disc = ellipse(50, 50, 42, 42);
    border(c, [disc], 9);
    shape(c, disc, vertical(c, '#3aa0f0', '#123f9c'), 3);
    c.strokeStyle = '#ffffff';
    c.lineWidth = 5;
    for (let i = 0; i < 6; i++) {
      c.save();
      c.translate(50, 50);
      c.rotate((i * Math.PI) / 3);
      c.stroke(new Path2D('M0 0 V-34 M-9 -30 L0 -21 L9 -30 M-8 -17 L0 -9 L8 -17'));
      c.restore();
    }
  },
  reindeer(c) {
    const antlers = new Path2D('M38 36 C30 26 26 18 28 6 M31 24 C22 24 16 18 14 10 M62 36 C70 26 74 18 72 6 M69 24 C78 24 84 18 86 10');
    const ears = [ellipse(20, 45, 12, 6, 0.35), ellipse(80, 45, 12, 6, -0.35)];
    const head = new Path2D('M50 32 C68 32 75 44 71 60 C69 78 62 94 50 94 C38 94 31 78 29 60 C25 44 32 32 50 32 Z');
    c.strokeStyle = '#ffffff';
    c.lineWidth = 14;
    c.stroke(antlers);
    border(c, [...ears, head], 9);
    c.strokeStyle = INK;
    c.lineWidth = 8;
    c.stroke(antlers);
    c.strokeStyle = '#d9a05b';
    c.lineWidth = 4.5;
    c.stroke(antlers);
    for (const e of ears) shape(c, e, '#a8683a');
    shape(c, head, '#a8683a', 3);
    shape(c, ellipse(50, 77, 15, 13), '#e2b98a', 0);
    eye(c, 40, 54, 6);
    eye(c, 60, 54, 6);
    shape(c, ellipse(50, 72, 8.5, 7), '#ee1c25', 2.5);
    shape(c, ellipse(47, 69.5, 2.4, 1.7), '#ffffff', 0);
  },
  shark(c) {
    const body = new Path2D('M6 54 C16 34 34 27 50 27 C56 14 66 8 74 8 C70 18 70 26 72 34 C80 40 84 44 87 48 L97 30 C98 46 97 60 98 74 L86 60 C76 74 60 80 44 79 C26 78 12 70 6 54 Z');
    const belly = new Path2D('M10 60 C26 68 58 70 84 59 C74 73 60 78 44 77.5 C28 77 16 70 10 60 Z');
    const fin = new Path2D('M48 66 C50 78 44 88 36 94 C34 84 34 74 38 66 Z');
    border(c, [body, fin], 9);
    shape(c, body, vertical(c, '#5e8fb8', '#3e6a94'), 3);
    shape(c, belly, '#f2f6fa', 0);
    shape(c, fin, '#3e6a94', 2.5);
    const mouth = poly([[12, 56], [36, 59], [30, 68], [18, 65]]);
    shape(c, mouth, '#a3122b', 2.5);
    for (const x of [15, 21, 27]) shape(c, poly([[x, 57], [x + 5.5, 57.6], [x + 2.6, 62.5]]), '#ffffff', 0);
    eye(c, 30, 46, 5.5);
    c.strokeStyle = INK;
    c.lineWidth = 2.5;
    c.stroke(new Path2D('M24 38 L35 42 M54 46 C52 51 52 55 54 60 M60 46 C58 51 58 55 60 60'));
  },
  dragon(c) {
    const fire = new Path2D('M26 66 C16 60 10 64 3 58 C6 68 4 72 2 80 C10 78 12 84 20 88 C20 82 26 80 30 74 Z');
    const head = new Path2D('M20 56 C22 46 34 44 42 40 C46 26 60 20 72 26 C88 34 94 54 90 74 C88 84 82 92 76 95 C64 96 54 92 50 82 C40 82 28 80 22 72 C28 70 34 70 40 68 C32 68 22 66 20 56 Z');
    const horns = [new Path2D('M58 27 C56 16 60 8 70 4 C68 14 70 20 72 27 Z'), new Path2D('M74 29 C76 18 82 12 93 11 C88 18 87 26 86 36 Z')];
    const spikes = [poly([[90, 44], [99, 48], [92, 56]]), poly([[92, 60], [99, 66], [91, 72]])];
    border(c, [fire, head, ...horns, ...spikes], 8);
    shape(c, fire, vertical(c, '#ffd21f', '#f0401a'), 2.5);
    for (const h of [...horns, ...spikes]) shape(c, h, '#ffc845');
    shape(c, head, vertical(c, '#54cf55', '#1f8a3e'), 3);
    shape(c, new Path2D('M66 91 C62 80 66 66 78 60 C84 70 82 84 76 92 Z'), '#c9ef8f', 0);
    eye(c, 57, 44, 7);
    c.strokeStyle = INK;
    c.lineWidth = 3;
    c.stroke(new Path2D('M48 34 L63 38'));
    shape(c, ellipse(28, 53, 2.6, 2), INK, 0);
    for (const x of [28, 35, 42]) shape(c, poly([[x, 66.5], [x + 5, 66.5], [x + 2.5, 72]]), '#ffffff', 1);
  },
  seven(c) {
    const disc = ellipse(50, 50, 43, 43);
    border(c, [disc], 9);
    shape(c, disc, '#ffffff', 5);
    shape(c, poly([[27, 22], [75, 22], [75, 34], [53, 81], [37, 81], [58, 36], [27, 36]]), INK, 0);
  },
};

/** Draw a sticker into the top-left size x size square of a canvas. Unknown ids draw nothing. */
export function drawSticker(ctx: CanvasRenderingContext2D, id: string, size: number): void {
  if (!Object.hasOwn(ART, id)) return;
  ctx.save();
  ctx.scale(size / 100, size / 100);
  ctx.translate(4, 4);
  ctx.scale(0.92, 0.92); // keep the white border inside the picture
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ART[id](ctx);
  ctx.restore();
}
