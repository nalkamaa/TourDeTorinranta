import fs from 'node:fs/promises';
import path from 'node:path';

const PROJECT_ROOT = path.resolve('c:/Puuha/OuluRace');
const OSM_PATH = path.join(PROJECT_ROOT, 'docs/scene-plan/data/oulu_osm_parsed.json');
const META_PATH = path.join(PROJECT_ROOT, 'public/track_meta.json');
const OUT_DOCS = path.join(PROJECT_ROOT, 'docs/scene-plan/svgs');
const OUT_ART = 'C:/Users/nalka/.gemini/antigravity/brain/afcdc255-4e64-4516-af40-a8b4b49c228a/scene_plan_assets/svgs';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Convert Three.js (x, y, z) -> Blender metric (East x, North -z)
const t2m = (p) => [p[0], -p[2]];

const HERO_REGEX = /tuomiokirkko|kauppahalli|teatteri|kirjasto|kaupungintalo|aitta|tervasoihtu|loimu|lyseo|suomen pankki|valkea|tähtitorni|linnan kellari/i;

function makeProjector(bbox, svgW, svgH, pad = 48) {
  const [minX, minY, maxX, maxY] = bbox;
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const scale = Math.min((svgW - pad * 2) / spanX, (svgH - pad * 2) / spanY);
  const ox = (svgW - spanX * scale) * 0.5;
  const oy = (svgH - spanY * scale) * 0.5;
  return {
    scale,
    toSvg: ([mx, my]) => [
      Math.round((ox + (mx - minX) * scale) * 10) / 10,
      Math.round((oy + (maxY - my) * scale) * 10) / 10,
    ],
  };
}

function ptsToAttr(pts, proj) {
  return pts.map((p) => proj.toSvg(p).join(',')).join(' ');
}

function inBbox(pts, bbox) {
  const [minX, minY, maxX, maxY] = bbox;
  for (const [x, y] of pts) {
    if (x >= minX - 40 && x <= maxX + 40 && y >= minY - 40 && y <= maxY + 40) return true;
  }
  return false;
}

function svgHeader(w, h, title) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <title>${esc(title)}</title>
  <defs>
    <linearGradient id="trackGrad" x1="0%" y1="100%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#ffae42"/>
      <stop offset="50%" stop-color="#ff6b4a"/>
      <stop offset="100%" stop-color="#ffae42"/>
    </linearGradient>
    <linearGradient id="sunGlow" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ffd27d" stop-opacity="0.45"/>
      <stop offset="100%" stop-color="#ff6b4a" stop-opacity="0.0"/>
    </linearGradient>
    <marker id="arrowAmber" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
      <path d="M0,1 L7,4 L0,7 Z" fill="#ffae42"/>
    </marker>
    <marker id="arrowCyan" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto">
      <path d="M0,1 L7,4 L0,7 Z" fill="#5ce1e6"/>
    </marker>
    <marker id="arrowDim" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
      <path d="M0,0.5 L6,3 L0,5.5 Z" fill="#9fb0cc"/>
    </marker>
    <pattern id="gridPattern" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M 40 0 L 0 0 0 40" fill="none" stroke="#1b2436" stroke-width="1"/>
    </pattern>
  </defs>
  <rect width="${w}" height="${h}" fill="#0d111a"/>
  <rect width="${w}" height="${h}" fill="url(#gridPattern)"/>`;
}

function renderOsmContext(osm, trackPtsM, bbox, proj) {
  const out = [];
  // Water backdrop polygon on West/North estuary side (approx shoreline from (-380,-180)->(-355,-87)->(-158,225)->(-70,350)->(-80,550))
  const seaPoly = [[-900, -600], [-365, -130], [-348, -65], [-210, 155], [-168, 228], [-115, 315], [-90, 580], [-900, 580]];
  out.push(`  <polygon points="${ptsToAttr(seaPoly, proj)}" fill="#0e2238" stroke="#244a70" stroke-width="1.5"/>`);

  // OSM water polygons
  for (const w of osm.waters) {
    if (!inBbox(w.pts, bbox)) continue;
    if (w.kind === 'coastline') {
      out.push(`  <polyline points="${ptsToAttr(w.pts, proj)}" fill="none" stroke="#3a7ab8" stroke-width="2" stroke-dasharray="6,4"/>`);
    } else {
      out.push(`  <polygon points="${ptsToAttr(w.pts, proj)}" fill="#102944" stroke="#2e5f8f" stroke-width="1.2" opacity="0.85"/>`);
    }
  }

  // Parks & Squares
  for (const pk of osm.parks) {
    if (!inBbox(pk.pts, bbox)) continue;
    const fill = pk.kind === 'square' || pk.kind === 'pedestrian' ? '#232836' : '#183324';
    const stroke = pk.kind === 'square' || pk.kind === 'pedestrian' ? '#3f4961' : '#2d5c3f';
    out.push(`  <polygon points="${ptsToAttr(pk.pts, proj)}" fill="${fill}" stroke="${stroke}" stroke-width="1" opacity="0.85"/>`);
  }

  // Street grid lines
  for (const r of osm.roads) {
    if (!inBbox(r.pts, bbox)) continue;
    const isVehicular = ['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street'].includes(r.highway);
    const sw = isVehicular ? Math.max(1.5, proj.scale * 4.5) : 0.8;
    const col = isVehicular ? '#1d2638' : '#18202e';
    out.push(`  <polyline points="${ptsToAttr(r.pts, proj)}" fill="none" stroke="${col}" stroke-width="${sw.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`);
  }

  // Real OSM Building footprints
  for (const b of osm.buildings) {
    if (!inBbox(b.pts, bbox)) continue;
    const isHero = HERO_REGEX.test(b.name) || (Math.hypot(b.centroid[0] - 28, b.centroid[1] - 40) < 35);
    const fill = isHero ? '#d98a2b' : (b.name ? '#313d54' : '#232d40');
    const stroke = isHero ? '#ffd27d' : '#435370';
    const sw = isHero ? 1.8 : 0.8;
    out.push(`  <polygon points="${ptsToAttr(b.pts, proj)}" fill="${fill}" fill-opacity="${isHero ? '0.88' : '0.82'}" stroke="${stroke}" stroke-width="${sw}"/>`);
  }

  // Track asphalt ribbon + glowing centerline
  const roadPx = Math.max(6, proj.scale * 12.0);
  const trackAttr = ptsToAttr(trackPtsM, proj);
  out.push(`  <polygon points="${trackAttr}" fill="none" stroke="#11151f" stroke-width="${(roadPx + 4).toFixed(1)}" stroke-linejoin="round"/>`);
  out.push(`  <polygon points="${trackAttr}" fill="none" stroke="url(#trackGrad)" stroke-width="${Math.max(2.6, roadPx * 0.42).toFixed(1)}" stroke-linejoin="round"/>`);
  out.push(`  <polygon points="${trackAttr}" fill="none" stroke="#fff6e6" stroke-width="1" stroke-dasharray="6,6" stroke-linejoin="round" opacity="0.75"/>`);

  return out.join('\n');
}

function drawCompassAndScale(svgW, svgH, scalePxPerMeter, sunOrigin = [120, 120]) {
  const m100 = Math.round(100 * scalePxPerMeter);
  const m50 = Math.round(50 * scalePxPerMeter);
  const barW = m100 >= 65 ? m100 : m50;
  const barLabel = m100 >= 65 ? '100 m' : '50 m';
  return `
  <!-- North Compass -->
  <g transform="translate(${svgW - 64}, 76)">
    <circle r="24" fill="#121826" stroke="#3b4c6b" stroke-width="1.4"/>
    <polygon points="0,-17 5,3 0,-1 -5,3" fill="#ffae42"/>
    <polygon points="0,17 5,3 0,7 -5,3" fill="#5e7094"/>
    <text x="0" y="-27" text-anchor="middle" fill="#ffd27d" font-family="Inter,sans-serif" font-size="11" font-weight="700">N</text>
  </g>
  <!-- WNW Golden Hour Sun Vector (Azimuth 297 deg, Elev 7.5 deg) -->
  <g transform="translate(${sunOrigin[0]}, ${sunOrigin[1]})">
    <circle r="26" fill="url(#sunGlow)"/>
    <circle r="8" fill="#ffd27d"/>
    <line x1="8" y1="4" x2="54" y2="27" stroke="#ffae42" stroke-width="2" stroke-dasharray="4,3" marker-end="url(#arrowAmber)"/>
    <text x="0" y="-14" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10" font-weight="700">SUN 297° WNW • 7.5° ELEV</text>
  </g>
  <!-- Scale Bar -->
  <g transform="translate(28, ${svgH - 30})">
    <rect x="-8" y="-18" width="${barW + 64}" height="28" rx="6" fill="#121826" fill-opacity="0.88" stroke="#31415e"/>
    <line x1="0" y1="0" x2="${barW}" y2="0" stroke="#fff4e2" stroke-width="3"/>
    <line x1="0" y1="-5" x2="0" y2="5" stroke="#fff4e2" stroke-width="2"/>
    <line x1="${barW}" y1="-5" x2="${barW}" y2="5" stroke="#fff4e2" stroke-width="2"/>
    <text x="${barW + 8}" y="4" fill="#fff4e2" font-family="JetBrains Mono,monospace" font-size="11" font-weight="700">${barLabel}</text>
  </g>`;
}

const TURNS = [
  { id: 'S/F', name: 'Kauppatori Start', mx: -293.9, my: 11.1, dir: 'NNE' },
  { id: 'T1', name: 'Ojakatu Right', mx: -158.5, my: 225.2, dir: 'R 115°' },
  { id: 'T2', name: 'Aleksanterinkatu Left', mx: -100.2, my: 187.3, dir: 'L 95°' },
  { id: 'T3', name: 'Pokkitörmä Right', mx: -49.4, my: 298.8, dir: 'R 92°' },
  { id: 'T4', name: 'Cathedral Kink', mx: 174.5, my: 226.3, dir: 'R 15°' },
  { id: 'T5', name: 'Uusikatu Right', mx: 353.6, my: 110.4, dir: 'R 90°' },
  { id: 'T6', name: 'Hallituskatu Right', mx: 232.8, my: -95.9, dir: 'R 90°' },
  { id: 'T7', name: 'Torikatu Left', mx: -37.1, my: 83.6, dir: 'L 85°' },
  { id: 'T8', name: 'Saaristonkatu Right', mx: -206.0, my: -186.2, dir: 'R 90°' },
  { id: 'T9', name: 'Rantakatu Hairpin', mx: -355.0, my: -87.0, dir: 'R 90°' },
];

const HERO_LABELS = [
  { name: 'Kauppahalli (1901)', mx: -343.3, my: -13.7, dx: -12, dy: 28 },
  { name: 'Toripolliisi', mx: -315.1, my: 5.6, dx: -36, dy: -16 },
  { name: 'Toriaitat Granaries', mx: -289.0, my: 62.0, dx: -75, dy: -20 },
  { name: 'Oulu Theatre (1972)', mx: -426.9, my: 171.9, dx: -15, dy: 42 },
  { name: 'Central Library Saari', mx: -378.6, my: 252.8, dx: -20, dy: -36 },
  { name: 'Oulu Cathedral (1832)', mx: 199.4, my: 160.0, dx: 0, dy: -36 },
  { name: 'Franzén Park', mx: 94.0, my: 195.1, dx: 0, dy: 0 },
  { name: 'Oulun Lyseo', mx: 65.0, my: 175.0, dx: -10, dy: 26 },
  { name: 'Oulu City Hall (1886)', mx: 14.0, my: 50.0, dx: 12, dy: -30 },
  { name: 'Otto Karhi Park', mx: 136.4, my: -39.0, dx: 0, dy: 0 },
  { name: 'Rotuaari & Valkea', mx: -47.0, my: -115.0, dx: 15, dy: 20 },
  { name: 'Linnansaari & Tähtitorni', mx: -160.0, my: 460.0, dx: 0, dy: -22 },
];

function buildMasterMap(osm, trackPtsM, meta) {
  const w = 1200, h = 900;
  const bbox = [-520, -250, 420, 500];
  const proj = makeProjector(bbox, w, h, 56);
  const parts = [svgHeader(w, h, 'Oulu Route #1 Master Circuit Map')];
  parts.push(renderOsmContext(osm, trackPtsM, bbox, proj));

  // Sector dividers (4 equal quarters along spline)
  const sectors = [
    { label: 'SECTOR 1: TORINRANTA', idx: 45, col: '#ffae42' },
    { label: 'SECTOR 2: POKKITÖRMÄ & CATHEDRAL', idx: 165, col: '#ff7b54' },
    { label: 'SECTOR 3: UUSIKATU & CITY HALL', idx: 280, col: '#5ce1e6' },
    { label: 'SECTOR 4: ROTUAARI & SAARISTONKATU', idx: 390, col: '#c792ea' },
  ];
  for (const s of sectors) {
    const p = t2m(meta.points[s.idx].pos);
    const [sx, sy] = proj.toSvg(p);
    parts.push(`  <rect x="${sx - 92}" y="${sy - 26}" width="184" height="20" rx="5" fill="#0d111a" fill-opacity="0.9" stroke="${s.col}" stroke-width="1.2"/>`);
    parts.push(`  <text x="${sx}" y="${sy - 12}" text-anchor="middle" fill="${s.col}" font-family="Inter,sans-serif" font-size="10" font-weight="700">${esc(s.label)}</text>`);
  }

  // Hero labels
  for (const hl of HERO_LABELS) {
    const [hx, hy] = proj.toSvg([hl.mx, hl.my]);
    const lx = hx + hl.dx, ly = hy + hl.dy;
    if (hl.dx !== 0 || hl.dy !== 0) {
      parts.push(`  <line x1="${hx}" y1="${hy}" x2="${lx}" y2="${ly}" stroke="#ffd27d" stroke-width="1" stroke-dasharray="2,2"/>`);
    }
    parts.push(`  <circle cx="${hx}" cy="${hy}" r="3.5" fill="#ffd27d"/>`);
    parts.push(`  <text x="${lx}" y="${ly - 4}" text-anchor="middle" fill="#fff4e2" font-family="Inter,sans-serif" font-size="11" font-weight="700" paint-order="stroke" stroke="#0d111a" stroke-width="3">${esc(hl.name)}</text>`);
  }

  // Turn callout pills
  for (const t of TURNS) {
    const [tx, ty] = proj.toSvg([t.mx, t.my]);
    const isSF = t.id === 'S/F';
    parts.push(`  <circle cx="${tx}" cy="${ty}" r="${isSF ? 13 : 10}" fill="${isSF ? '#ff5e4d' : '#141c2c'}" stroke="#ffd27d" stroke-width="2"/>`);
    parts.push(`  <text x="${tx}" y="${ty + 3.5}" text-anchor="middle" fill="#ffffff" font-family="JetBrains Mono,monospace" font-size="${isSF ? 9 : 9.5}" font-weight="800">${esc(t.id)}</text>`);
  }

  // Title Card & Legend
  parts.push(`
  <rect x="20" y="18" width="430" height="72" rx="10" fill="#111726" fill-opacity="0.92" stroke="#ffae42" stroke-opacity="0.5"/>
  <text x="36" y="44" fill="#ffae42" font-family="Inter,sans-serif" font-size="11" font-weight="800" letter-spacing="1.5">OULU STREET GP • ROUTE #1 MASTER CIRCUIT (OSM + BLENDER)</text>
  <text x="36" y="66" fill="#fff4e2" font-family="Inter,sans-serif" font-size="18" font-weight="800">Torinranta, Cathedral &amp; City Hall (2,008 m)</text>
  <text x="36" y="82" fill="#9fb0cc" font-family="JetBrains Mono,monospace" font-size="10.5">742 Real OSM Buildings • 9 Turns • Clockwise • Target Lap ~60s</text>

  <rect x="${w - 270}" y="${h - 122}" width="250" height="104" rx="10" fill="#111726" fill-opacity="0.92" stroke="#31415e"/>
  <text x="${w - 254}" y="${h - 100}" fill="#ffd27d" font-family="Inter,sans-serif" font-size="11" font-weight="700">MAP LEGEND</text>
  <rect x="${w - 254}" y="${h - 86}" width="16" height="10" fill="#d98a2b" stroke="#ffd27d"/><text x="${w - 230}" y="${h - 77}" fill="#e2e8f0" font-family="Inter,sans-serif" font-size="10.5">Hero Oulu Landmarks (Custom Blender)</text>
  <rect x="${w - 254}" y="${h - 68}" width="16" height="10" fill="#232d40" stroke="#435370"/><text x="${w - 230}" y="${h - 59}" fill="#e2e8f0" font-family="Inter,sans-serif" font-size="10.5">OSM Downtown City Blocks</text>
  <rect x="${w - 254}" y="${h - 50}" width="16" height="10" fill="#183324" stroke="#2d5c3f"/><text x="${w - 230}" y="${h - 41}" fill="#e2e8f0" font-family="Inter,sans-serif" font-size="10.5">Parks (Franzén / Otto Karhi / Hallitus)</text>
  <line x1="${w - 254}" y1="${h - 28}" x2="${w - 238}" y2="${h - 28}" stroke="#ff7b54" stroke-width="4"/><text x="${w - 230}" y="${h - 24}" fill="#e2e8f0" font-family="Inter,sans-serif" font-size="10.5">Porsche 911 Racing Line (12 m width)</text>
  `);
  parts.push(drawCompassAndScale(w, h, proj.scale, [120, 128]));
  parts.push('</svg>');
  return parts.join('\n');
}

function buildSectorMap(osm, trackPtsM, cfg) {
  const w = 1100, h = 800;
  const proj = makeProjector(cfg.bbox, w, h, 46);
  const parts = [svgHeader(w, h, cfg.title)];
  parts.push(renderOsmContext(osm, trackPtsM, cfg.bbox, proj));

  // Optional sightline cones
  for (const cone of cfg.cones || []) {
    const [ox, oy] = proj.toSvg(cone.origin);
    const [a1x, a1y] = proj.toSvg(cone.p1);
    const [a2x, a2y] = proj.toSvg(cone.p2);
    parts.push(`  <polygon points="${ox},${oy} ${a1x},${a1y} ${a2x},${a2y}" fill="#5ce1e6" fill-opacity="0.14" stroke="#5ce1e6" stroke-width="1.2" stroke-dasharray="4,3"/>`);
    const mx = (a1x + a2x) * 0.5, my = (a1y + a2y) * 0.5;
    parts.push(`  <text x="${mx}" y="${my}" text-anchor="middle" fill="#5ce1e6" font-family="Inter,sans-serif" font-size="10.5" font-weight="700">${esc(cone.label)}</text>`);
  }

  // Street labels & callouts
  for (const ann of cfg.annotations) {
    const [ax, ay] = proj.toSvg([ann.mx, ann.my]);
    parts.push(`  <rect x="${ax - 88}" y="${ay - 16}" width="176" height="30" rx="6" fill="#0d111a" fill-opacity="0.92" stroke="${ann.color || '#ffae42'}" stroke-width="1.3"/>`);
    parts.push(`  <text x="${ax}" y="${ay - 2}" text-anchor="middle" fill="${ann.color || '#ffd27d'}" font-family="Inter,sans-serif" font-size="10.5" font-weight="800">${esc(ann.title)}</text>`);
    parts.push(`  <text x="${ax}" y="${ay + 10}" text-anchor="middle" fill="#cbd5e1" font-family="JetBrains Mono,monospace" font-size="9">${esc(ann.sub)}</text>`);
  }

  // Turns inside bbox
  for (const t of TURNS) {
    if (t.mx < cfg.bbox[0] || t.mx > cfg.bbox[2] || t.my < cfg.bbox[1] || t.my > cfg.bbox[3]) continue;
    const [tx, ty] = proj.toSvg([t.mx, t.my]);
    parts.push(`  <circle cx="${tx}" cy="${ty}" r="13" fill="#ff5e4d" stroke="#fff4e2" stroke-width="2"/>`);
    parts.push(`  <text x="${tx}" y="${ty + 4}" text-anchor="middle" fill="#ffffff" font-family="JetBrains Mono,monospace" font-size="10" font-weight="800">${esc(t.id)}</text>`);
  }

  parts.push(`
  <rect x="20" y="18" width="490" height="66" rx="10" fill="#111726" fill-opacity="0.93" stroke="#ffae42" stroke-opacity="0.5"/>
  <text x="36" y="41" fill="#ffae42" font-family="Inter,sans-serif" font-size="11" font-weight="800" letter-spacing="1.4">${esc(cfg.kicker)}</text>
  <text x="36" y="62" fill="#fff4e2" font-family="Inter,sans-serif" font-size="17" font-weight="800">${esc(cfg.title)}</text>
  <text x="36" y="76" fill="#9fb0cc" font-family="JetBrains Mono,monospace" font-size="10">${esc(cfg.subtitle)}</text>
  `);
  parts.push(drawCompassAndScale(w, h, proj.scale, [115, 118]));
  parts.push('</svg>');
  return parts.join('\n');
}

function buildTelemetrySvg(meta) {
  const w = 1200, h = 480;
  const pts = meta.points;
  const totalLen = meta.totalLength;

  // Compute simulated Porsche 911 GT3 speed profile along curvature
  // First pass: corner max speeds v = sqrt(mu * g / |curv|) clamped to 61 m/s (~220 km/h)
  const vMax = new Array(pts.length).fill(60.5);
  for (let i = 0; i < pts.length; i++) {
    const c = Math.max(Math.abs(pts[i].curv), 0.001);
    const vCorner = Math.sqrt((1.35 * 9.81) / c);
    vMax[i] = Math.min(60.5, Math.max(16.0, vCorner));
  }
  // Forward accel pass (12 m/s^2) & backward braking pass (22 m/s^2) over 2 laps for loop wrap
  const vSim = [...vMax];
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < pts.length; i++) {
      const next = (i + 1) % pts.length;
      const ds = (pts[next].s >= pts[i].s ? pts[next].s - pts[i].s : totalLen - pts[i].s + pts[next].s);
      vSim[next] = Math.min(vSim[next], Math.sqrt(vSim[i] * vSim[i] + 2 * 11.5 * ds));
    }
    for (let i = pts.length - 1; i >= 0; i--) {
      const next = (i + 1) % pts.length;
      const ds = (pts[next].s >= pts[i].s ? pts[next].s - pts[i].s : totalLen - pts[i].s + pts[next].s);
      vSim[i] = Math.min(vSim[i], Math.sqrt(vSim[next] * vSim[next] + 2 * 21.0 * ds));
    }
  }
  let lapSec = 0;
  for (let i = 0; i < pts.length; i++) {
    const next = (i + 1) % pts.length;
    const ds = (pts[next].s >= pts[i].s ? pts[next].s - pts[i].s : totalLen - pts[i].s + pts[next].s);
    lapSec += ds / Math.max(10, (vSim[i] + vSim[next]) * 0.5);
  }

  const parts = [svgHeader(w, h, 'Oulu Route #1 Elevation & Speed Telemetry')];
  const gx = 76, gy = 74, gw = w - 116, gh = 330;

  parts.push(`
  <text x="36" y="38" fill="#ffae42" font-family="Inter,sans-serif" font-size="12" font-weight="800" letter-spacing="1.4">ROUTE #1 FULL-LAP TELEMETRY PROFILE (0 – 2,008 m)</text>
  <text x="36" y="58" fill="#fff4e2" font-family="Inter,sans-serif" font-size="18" font-weight="800">Porsche 911 GT3 Target Speed, Road Elevation &amp; Braking Zones • Simulated Lap: ${lapSec.toFixed(1)} s</text>
  <rect x="${gx}" y="${gy}" width="${gw}" height="${gh}" rx="8" fill="#111726" stroke="#2c3a54"/>
  `);

  // Horizontal speed gridlines (0..240 km/h)
  for (let kmh = 40; kmh <= 220; kmh += 40) {
    const y = gy + gh - (kmh / 240) * gh;
    parts.push(`  <line x1="${gx}" y1="${y.toFixed(1)}" x2="${gx + gw}" y2="${y.toFixed(1)}" stroke="#202b40" stroke-dasharray="4,4"/>`);
    parts.push(`  <text x="${gx - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#9fb0cc" font-family="JetBrains Mono,monospace" font-size="10">${kmh}</text>`);
  }
  parts.push(`  <text x="20" y="${gy + gh * 0.5}" transform="rotate(-90 20 ${gy + gh * 0.5})" text-anchor="middle" fill="#ffae42" font-family="Inter,sans-serif" font-size="11" font-weight="700">SPEED (KM/H)</text>`);
  parts.push(`  <text x="${w - 22}" y="${gy + gh * 0.5}" transform="rotate(90 ${w - 22} ${gy + gh * 0.5})" text-anchor="middle" fill="#5ce1e6" font-family="Inter,sans-serif" font-size="11" font-weight="700">ELEVATION (+1.5m to +5.5m)</text>`);

  // Elevation area polygon (scaled 0..8m mapped to bottom 45% of chart)
  const elevPoly = [`${gx},${gy + gh}`];
  const speedLine = [];
  for (let i = 0; i < pts.length; i++) {
    const x = gx + (pts[i].s / totalLen) * gw;
    const ey = gy + gh - (pts[i].pos[1] / 12.0) * gh;
    const sy = gy + gh - ((vSim[i] * 3.6) / 240) * gh;
    elevPoly.push(`${x.toFixed(1)},${ey.toFixed(1)}`);
    speedLine.push(`${x.toFixed(1)},${sy.toFixed(1)}`);
  }
  elevPoly.push(`${gx + gw},${gy + gh}`);

  parts.push(`  <polygon points="${elevPoly.join(' ')}" fill="#5ce1e6" fill-opacity="0.16" stroke="#5ce1e6" stroke-width="1.8"/>`);
  parts.push(`  <polyline points="${speedLine.join(' ')}" fill="none" stroke="#ffae42" stroke-width="3" stroke-linejoin="round"/>`);

  // Turn distance markers
  for (const t of TURNS) {
    let bestI = 0, bestD = 1e9;
    for (let i = 0; i < pts.length; i++) {
      const [mx, my] = t2m(pts[i].pos);
      const d = Math.hypot(mx - t.mx, my - t.my);
      if (d < bestD) { bestD = d; bestI = i; }
    }
    const s = pts[bestI].s;
    const x = gx + (s / totalLen) * gw;
    const kmh = Math.round(vSim[bestI] * 3.6);
    parts.push(`  <line x1="${x.toFixed(1)}" y1="${gy}" x2="${x.toFixed(1)}" y2="${gy + gh}" stroke="#ff5e4d" stroke-opacity="0.4" stroke-dasharray="3,3"/>`);
    parts.push(`  <text x="${x.toFixed(1)}" y="${gy + gh + 18}" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10" font-weight="800">${esc(t.id)}</text>`);
    parts.push(`  <text x="${x.toFixed(1)}" y="${gy + gh + 32}" text-anchor="middle" fill="#9fb0cc" font-family="JetBrains Mono,monospace" font-size="9">${Math.round(s)}m</text>`);
    parts.push(`  <text x="${x.toFixed(1)}" y="${gy + 16}" text-anchor="middle" fill="#ff7b54" font-family="JetBrains Mono,monospace" font-size="9" font-weight="700">${kmh}km/h</text>`);
  }

  parts.push('</svg>');
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Multi-Angle Architectural Building Blueprints (4 Panels per 1200x820 sheet)
// ---------------------------------------------------------------------------
function blueprintShell(title, subtitle, specs) {
  const w = 1200, h = 820;
  const header = svgHeader(w, h, title);
  const frame = `
  <rect x="20" y="16" width="${w - 40}" height="58" rx="10" fill="#111726" stroke="#ffae42" stroke-opacity="0.5"/>
  <text x="36" y="40" fill="#ffae42" font-family="Inter,sans-serif" font-size="11" font-weight="800" letter-spacing="1.4">${esc(subtitle)}</text>
  <text x="36" y="62" fill="#fff4e2" font-family="Inter,sans-serif" font-size="18" font-weight="800">${esc(title)}</text>
  <text x="${w - 36}" y="52" text-anchor="end" fill="#5ce1e6" font-family="JetBrains Mono,monospace" font-size="11" font-weight="700">${esc(specs)}</text>`;
  const panels = [
    [20, 86, 572, 348, 'PANEL A • REAL OSM FOOTPRINT &amp; SUNSET ORIENTATION'],
    [608, 86, 572, 348, 'PANEL B • PRIMARY TRACK-FACING ELEVATION'],
    [20, 448, 572, 352, 'PANEL C • SECONDARY APPROACH ELEVATION'],
    [608, 448, 572, 352, 'PANEL D • ARCHITECTURAL SECTION / DETAIL SPEC'],
  ];
  const boxes = panels.map(([x, y, pw, ph, lbl]) => `
  <rect x="${x}" y="${y}" width="${pw}" height="${ph}" rx="10" fill="#111826" stroke="#2d3b55" stroke-width="1.3"/>
  <rect x="${x}" y="${y}" width="${pw}" height="28" rx="10" fill="#172236"/>
  <text x="${x + 14}" y="${y + 18}" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10.5" font-weight="700">${lbl}</text>`).join('');
  return { w, h, start: header + frame + boxes, panels };
}

function renderPanelOsmPlan(osm, trackPtsM, centerMx, centerMy, radiusM, panel, highlightRegex, extraNote) {
  const [px, py, pw, ph] = panel;
  const bbox = [centerMx - radiusM, centerMy - radiusM * 0.65, centerMx + radiusM, centerMy + radiusM * 0.65];
  const proj = makeProjector(bbox, pw, ph - 32, 26);
  const tx = (p) => { const [sx, sy] = proj.toSvg(p); return [px + sx, py + 30 + sy]; };
  const ptsStr = (pts) => pts.map((p) => tx(p).join(',')).join(' ');
  const out = [];
  // Clip path for panel
  const cid = `clip_${Math.round(px)}_${Math.round(py)}`;
  out.push(`  <clipPath id="${cid}"><rect x="${px + 2}" y="${py + 30}" width="${pw - 4}" height="${ph - 32}" rx="6"/></clipPath>`);
  out.push(`  <g clip-path="url(#${cid})">`);
  for (const w of osm.waters) {
    if (!inBbox(w.pts, bbox)) continue;
    out.push(`    <polygon points="${ptsStr(w.pts)}" fill="#102944" stroke="#2e5f8f" stroke-width="1"/>`);
  }
  for (const pk of osm.parks) {
    if (!inBbox(pk.pts, bbox)) continue;
    out.push(`    <polygon points="${ptsStr(pk.pts)}" fill="#183324" stroke="#2d5c3f" stroke-width="1"/>`);
  }
  for (const r of osm.roads) {
    if (!inBbox(r.pts, bbox)) continue;
    out.push(`    <polyline points="${ptsStr(r.pts)}" fill="none" stroke="#232d42" stroke-width="3"/>`);
  }
  for (const b of osm.buildings) {
    if (!inBbox(b.pts, bbox)) continue;
    const isTarget = highlightRegex.test(b.name) || (Math.hypot(b.centroid[0] - centerMx, b.centroid[1] - centerMy) < 16);
    out.push(`    <polygon points="${ptsStr(b.pts)}" fill="${isTarget ? '#e09532' : '#253147'}" stroke="${isTarget ? '#fff4e2' : '#435370'}" stroke-width="${isTarget ? 2 : 0.8}"/>`);
  }
  out.push(`    <polygon points="${ptsStr(trackPtsM)}" fill="none" stroke="#ff6b4a" stroke-width="4.5" stroke-linejoin="round"/>`);
  // Sun direction arrow
  out.push(`    <line x1="${px + 24}" y1="${py + 52}" x2="${px + 80}" y2="${py + 80}" stroke="#ffd27d" stroke-width="2" stroke-dasharray="3,2" marker-end="url(#arrowAmber)"/>`);
  out.push(`    <text x="${px + 22}" y="${py + 45}" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="9.5" font-weight="700">SUN 297°</text>`);
  out.push(`    <text x="${px + pw - 12}" y="${py + ph - 12}" text-anchor="end" fill="#9fb0cc" font-family="JetBrains Mono,monospace" font-size="9.5">${esc(extraNote)}</text>`);
  out.push('  </g>');
  return out.join('\n');
}

function buildCathedralBlueprint(osm, trackPtsM) {
  const sh = blueprintShell(
    'OULU CATHEDRAL (OULUN TUOMIOKIRKKO) — 4-ANGLE ARCHITECTURAL SPEC',
    'HERO LANDMARK 01 • C.L. ENGEL (1832 / 1845) • EMPIRE NEOCLASSICAL',
    'Footprint: 62.2×47.6 m | Tower: 56.5 m | Blender Budget: ~650 tris'
  );
  const pA = renderPanelOsmPlan(osm, trackPtsM, 199.4, 160.0, 95, sh.panels[0], /tuomiokirkko/i, 'Linnankatu (N) • Kirkkokatu (W)');

  // Panel B: North Track-Facing Elevation (from Linnankatu)
  const [bx, by] = sh.panels[1];
  const pB = `
  <g transform="translate(${bx}, ${by + 30})">
    <line x1="20" y1="278" x2="552" y2="278" stroke="#5ce1e6" stroke-width="1.5"/>
    <!-- Cruciform body + pediment -->
    <rect x="130" y="198" width="280" height="80" fill="#e6cc8a" stroke="#fff4e2" stroke-width="1.4"/>
    <polygon points="124,198 416,198 270,152" fill="#2c3340" stroke="#9fb0cc" stroke-width="1.2"/>
    <rect x="235" y="170" width="70" height="108" fill="#ecd69c" stroke="#fff4e2" stroke-width="1.2"/>
    <polygon points="228,170 312,170 270,144" fill="#d9be7c" stroke="#fff4e2" stroke-width="1.2"/>
    <!-- Central Crossing Dome -->
    <rect x="242" y="138" width="56" height="24" fill="#e6cc8a" stroke="#fff4e2"/>
    <path d="M242,138 A28,26 0 0,1 298,138 Z" fill="#468571" stroke="#8ad4bc" stroke-width="1.3"/>
    <!-- West Bell Tower rising right (56.5 m) -->
    <rect x="348" y="108" width="54" height="170" fill="#e6cc8a" stroke="#fff4e2" stroke-width="1.4"/>
    <rect x="355" y="84" width="40" height="24" fill="#f3ead4" stroke="#fff4e2"/>
    <circle cx="375" cy="145" r="10" fill="#1a2232" stroke="#ffd27d" stroke-width="1.5"/>
    <path d="M355,84 A20,18 0 0,1 395,84 Z" fill="#468571" stroke="#8ad4bc"/>
    <line x1="375" y1="66" x2="375" y2="30" stroke="#ffd27d" stroke-width="2.5"/>
    <line x1="367" y1="40" x2="383" y2="40" stroke="#ffd27d" stroke-width="2.2"/>
    <!-- Arched windows -->
    ${[150, 180, 210, 315].map(wx => `<rect x="${wx}" y="220" width="16" height="34" rx="8" fill="#ffbe6b" stroke="#5a4526"/>`).join('')}
    <!-- Dimension callout -->
    <line x1="438" y1="278" x2="438" y2="30" stroke="#5ce1e6" stroke-width="1" stroke-dasharray="3,2"/>
    <text x="448" y="156" fill="#5ce1e6" font-family="JetBrains Mono,monospace" font-size="11" font-weight="700">56.5 m SPIRE</text>
    <text x="270" y="302" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">North Facade viewed at 165 km/h down Linnankatu</text>
  </g>`;

  // Panel C: West Kirkkokatu Entrance Elevation
  const [cx, cy] = sh.panels[2];
  const pC = `
  <g transform="translate(${cx}, ${cy + 30})">
    <line x1="20" y1="282" x2="552" y2="282" stroke="#5ce1e6" stroke-width="1.5"/>
    <rect x="145" y="198" width="282" height="84" fill="#e6cc8a" stroke="#fff4e2" stroke-width="1.4"/>
    <polygon points="138,198 434,198 286,154" fill="#2c3340" stroke="#9fb0cc"/>
    <!-- Tall Front Bell Tower Centered -->
    <rect x="254" y="102" width="64" height="180" fill="#ecd69c" stroke="#fff4e2" stroke-width="1.5"/>
    <rect x="262" y="76" width="48" height="26" fill="#f3ead4" stroke="#fff4e2"/>
    <circle cx="286" cy="142" r="12" fill="#1a2232" stroke="#ffd27d" stroke-width="1.5"/>
    <path d="M262,76 A24,20 0 0,1 310,76 Z" fill="#468571" stroke="#8ad4bc" stroke-width="1.3"/>
    <line x1="286" y1="56" x2="286" y2="22" stroke="#ffd27d" stroke-width="2.5"/>
    <line x1="278" y1="32" x2="294" y2="32" stroke="#ffd27d" stroke-width="2.2"/>
    <rect x="274" y="232" width="24" height="50" rx="12" fill="#3b2c1e" stroke="#fff4e2"/>
    <text x="286" y="305" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">West Entrance Elevation (Facing Franzén Park &amp; Sunset)</text>
  </g>`;

  // Panel D: Section & PBR Swatches
  const [dx, dy] = sh.panels[3];
  const pD = `
  <g transform="translate(${dx}, ${dy + 30})">
    <line x1="24" y1="240" x2="360" y2="240" stroke="#5ce1e6" stroke-width="1.4"/>
    <rect x="64" y="150" width="240" height="90" fill="none" stroke="#fff4e2" stroke-width="1.5" stroke-dasharray="5,3"/>
    <path d="M148,150 L148,116 L220,116 L220,150" fill="none" stroke="#fff4e2" stroke-width="1.5"/>
    <path d="M148,116 A36,34 0 0,1 220,116" fill="#468571" fill-opacity="0.45" stroke="#8ad4bc" stroke-width="1.5"/>
    <text x="184" y="205" text-anchor="middle" fill="#9fb0cc" font-family="JetBrains Mono,monospace" font-size="10">1.5 m STONE WALLS</text>
    <!-- Material swatches -->
    <g transform="translate(385, 36)">
      <text x="0" y="0" fill="#ffd27d" font-family="Inter,sans-serif" font-size="11" font-weight="800">PBR MATERIALS</text>
      <rect x="0" y="14" width="28" height="20" rx="4" fill="#e8cf90" stroke="#fff"/><text x="36" y="28" fill="#e2e8f0" font-size="10" font-family="Inter,sans-serif">Empire Plaster #E8CF90</text>
      <rect x="0" y="44" width="28" height="20" rx="4" fill="#428570" stroke="#fff"/><text x="36" y="58" fill="#e2e8f0" font-size="10" font-family="Inter,sans-serif">Copper Patina #428570</text>
      <rect x="0" y="74" width="28" height="20" rx="4" fill="#24262b" stroke="#fff"/><text x="36" y="88" fill="#e2e8f0" font-size="10" font-family="Inter,sans-serif">Dark Slate Roof #24262B</text>
      <rect x="0" y="104" width="28" height="20" rx="4" fill="#f2c140" stroke="#fff"/><text x="36" y="118" fill="#e2e8f0" font-size="10" font-family="Inter,sans-serif">Gilded Cross #F2C140</text>
    </g>
    <text x="286" y="302" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">Cruciform Crossing Dome Section + Material Palette</text>
  </g>`;

  return sh.start + pA + pB + pC + pD + '\n</svg>';
}

function buildMarketHallBlueprint(osm, trackPtsM) {
  const sh = blueprintShell(
    'OULU MARKET HALL (KAUPPAHALLI, 1901) &amp; TORIPOLLIISI — 4-ANGLE SPEC',
    'HERO LANDMARK 02 • LINDAHL &amp; THOMÉ • NEO-GOTHIC RED BRICK',
    'Footprint: 50.8×52.5 m (2 aisles) | Twin Turrets: ~15 m | Statue: 2.2 m Bronze'
  );
  const pA = renderPanelOsmPlan(osm, trackPtsM, -330, -6, 72, sh.panels[0], /kauppahalli/i, 'Rantakatu S/F Straight (E)');

  const [bx, by] = sh.panels[1];
  const pB = `
  <g transform="translate(${bx}, ${by + 30})">
    <line x1="20" y1="278" x2="552" y2="278" stroke="#5ce1e6" stroke-width="1.5"/>
    <rect x="85" y="178" width="400" height="100" fill="#942b23" stroke="#f0e4ce" stroke-width="1.4"/>
    <polygon points="75,178 495,178 475,126 95,126" fill="#232830" stroke="#9fb0cc"/>
    <!-- Twin Corner Turrets -->
    <rect x="78" y="140" width="44" height="138" fill="#942b23" stroke="#f0e4ce" stroke-width="1.3"/>
    <polygon points="72,140 128,140 100,82" fill="#232830" stroke="#9fb0cc"/>
    <rect x="448" y="140" width="44" height="138" fill="#942b23" stroke="#f0e4ce" stroke-width="1.3"/>
    <polygon points="442,140 498,140 470,82" fill="#232830" stroke="#9fb0cc"/>
    <!-- Cream trim + glowing arched market windows -->
    <rect x="85" y="175" width="400" height="7" fill="#ebe1ce"/>
    ${[145, 195, 245, 295, 345, 395].map(wx => `<rect x="${wx}" y="200" width="28" height="52" rx="14" fill="#ffb85c" stroke="#ebe1ce" stroke-width="1.4"/>`).join('')}
    <text x="286" y="302" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">East Facade Facing Rantakatu Start/Finish Straight (Warm Dusk Glow)</text>
  </g>`;

  const [cx, cy] = sh.panels[2];
  const pC = `
  <g transform="translate(${cx}, ${cy + 30})">
    <line x1="20" y1="282" x2="552" y2="282" stroke="#5ce1e6" stroke-width="1.5"/>
    <!-- Dual-aisle twin brick gables -->
    <rect x="130" y="182" width="146" height="100" fill="#942b23" stroke="#ebe1ce" stroke-width="1.4"/>
    <polygon points="124,182 282,182 203,104" fill="#942b23" stroke="#ebe1ce" stroke-width="1.4"/>
    <rect x="276" y="182" width="146" height="100" fill="#942b23" stroke="#ebe1ce" stroke-width="1.4"/>
    <polygon points="270,182 428,182 349,104" fill="#942b23" stroke="#ebe1ce" stroke-width="1.4"/>
    <rect x="182" y="212" width="42" height="70" rx="21" fill="#ffb85c" stroke="#ebe1ce" stroke-width="1.5"/>
    <rect x="328" y="212" width="42" height="70" rx="21" fill="#ffb85c" stroke="#ebe1ce" stroke-width="1.5"/>
    <text x="286" y="305" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">North / South Neo-Gothic Twin-Aisle Brick Gable Elevation</text>
  </g>`;

  const [dx, dy] = sh.panels[3];
  const pD = `
  <g transform="translate(${dx}, ${dy + 30})">
    <line x1="30" y1="274" x2="290" y2="274" stroke="#5ce1e6" stroke-width="1.5"/>
    <!-- Toripolliisi Granite Plinth + Bronze Statue -->
    <rect x="120" y="218" width="80" height="56" fill="#73706c" stroke="#d4cfc7" stroke-width="1.4"/>
    <ellipse cx="160" cy="182" rx="26" ry="36" fill="#4a3c2f" stroke="#c9a56b" stroke-width="1.4"/>
    <circle cx="160" cy="134" r="15" fill="#4a3c2f" stroke="#c9a56b" stroke-width="1.4"/>
    <rect x="142" y="114" width="36" height="14" rx="4" fill="#3a2e24" stroke="#c9a56b"/>
    <text x="160" y="298" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10.5">TORIPOLLIISI (1987) • 3.6 m total</text>
    <g transform="translate(330, 54)">
      <text x="0" y="0" fill="#ffd27d" font-family="Inter,sans-serif" font-size="11" font-weight="800">SCENE INTEGRATION</text>
      <text x="0" y="24" fill="#e2e8f0" font-size="10.5" font-family="Inter,sans-serif">• Sits 21 m W of Start/Finish</text>
      <text x="0" y="44" fill="#e2e8f0" font-size="10.5" font-family="Inter,sans-serif">• Kauppahalli brick #942B23</text>
      <text x="0" y="64" fill="#e2e8f0" font-size="10.5" font-family="Inter,sans-serif">• Limestone trim #EBE1CE</text>
      <text x="0" y="84" fill="#e2e8f0" font-size="10.5" font-family="Inter,sans-serif">• Bronze metallic=0.82, R=0.38</text>
      <text x="0" y="104" fill="#e2e8f0" font-size="10.5" font-family="Inter,sans-serif">• Warm amber hall glass glow</text>
    </g>
  </g>`;

  return sh.start + pA + pB + pC + pD + '\n</svg>';
}

function buildGranariesBlueprint(osm, trackPtsM) {
  const sh = blueprintShell(
    'TORINRANTA RED GRANARIES (TORIAITAT) &amp; QUAY SEAWALL — 4-ANGLE SPEC',
    'HERO LANDMARK 03 • 19TH-CENTURY TIMBER WAREHOUSES • RANTAKATU WEST',
    'Footprints: ~11×11 m each (Aitta 22, Suola-Aitta, Tervasoihtu, Loimu) | 1.5–2 Floors'
  );
  const pA = renderPanelOsmPlan(osm, trackPtsM, -288, 62, 65, sh.panels[0], /aitta|tervasoihtu|loimu/i, 'Rantakatu Waterfront Row');

  const [bx, by] = sh.panels[1];
  const pB = `
  <g transform="translate(${bx}, ${by + 30})">
    <line x1="20" y1="278" x2="552" y2="278" stroke="#5ce1e6" stroke-width="1.5"/>
    ${[60, 170, 280, 390].map((gx, idx) => `
      <rect x="${gx}" y="176" width="88" height="102" fill="#82221a" stroke="#f0d9c8" stroke-width="1.3"/>
      <polygon points="${gx - 6},176 ${gx + 94},176 ${gx + 44},122" fill="#232830" stroke="#9fb0cc"/>
      <rect x="${gx + 18}" y="218" width="52" height="40" fill="#ffb85c" stroke="#f0d9c8"/>
      <text x="${gx + 44}" y="294" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="9">${['LOIMU', 'AITTA 22', 'TERVASOIHTU', 'SUOLA-AITTA'][idx]}</text>
    `).join('')}
  </g>`;

  const [cx, cy] = sh.panels[2];
  const pC = `
  <g transform="translate(${cx}, ${cy + 30})">
    <rect x="20" y="246" width="532" height="44" fill="#102944"/>
    <rect x="20" y="218" width="532" height="28" fill="#5c5955" stroke="#9fb0cc"/>
    ${[60, 170, 280, 390].map((gx) => `
      <rect x="${gx}" y="128" width="88" height="90" fill="#82221a" stroke="#f0d9c8" stroke-width="1.2"/>
      <polygon points="${gx - 6},128 ${gx + 94},128 ${gx + 44},84" fill="#232830" stroke="#9fb0cc"/>
    `).join('')}
    <text x="286" y="306" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">West Estuary Elevation (Granite Quay Wall + Wooden Gables Reflecting in Sunset)</text>
  </g>`;

  const [dx, dy] = sh.panels[3];
  const pD = `
  <g transform="translate(${dx}, ${dy + 30})">
    <rect x="30" y="236" width="190" height="42" fill="#102944"/>
    <rect x="220" y="198" width="320" height="80" fill="#232b3b"/>
    <rect x="210" y="196" width="22" height="82" fill="#635f5a" stroke="#cbd5e1"/>
    <rect x="255" y="108" width="120" height="88" fill="#82221a" stroke="#f0d9c8" stroke-width="1.4"/>
    <polygon points="248,108 382,108 315,58" fill="#232830" stroke="#9fb0cc"/>
    <rect x="405" y="182" width="120" height="14" fill="#2f3542" stroke="#ffae42"/>
    <text x="465" y="172" text-anchor="middle" fill="#ffae42" font-family="JetBrains Mono,monospace" font-size="9.5">RANTAKATU +1.5m</text>
    <text x="125" y="262" text-anchor="middle" fill="#5ce1e6" font-family="JetBrains Mono,monospace" font-size="9.5">WATER 0.0m</text>
    <text x="286" y="302" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">Section: Estuary Water (0.0m) -&gt; Granite Quay (+1.4m) -&gt; Granary -&gt; Rantakatu</text>
  </g>`;

  return sh.start + pA + pB + pC + pD + '\n</svg>';
}

function buildTheatreLibraryBlueprint(osm, trackPtsM) {
  const sh = blueprintShell(
    'OULU THEATRE (1972) &amp; CENTRAL LIBRARY SAARI (1982) — 4-ANGLE SPEC',
    'HERO LANDMARK 04 • MARJATTA &amp; MARTTI JAATINEN • VÄNMANNI ISLAND BRUTALISM',
    'Theatre: 89×89 m | Library: 60×66 m | Cantilevered Concrete Over Water'
  );
  const pA = renderPanelOsmPlan(osm, trackPtsM, -400, 210, 125, sh.panels[0], /teatteri|kirjasto/i, 'Vänmanninsaari Across Channel');

  const [bx, by] = sh.panels[1];
  const pB = `
  <g transform="translate(${bx}, ${by + 30})">
    <rect x="20" y="246" width="532" height="44" fill="#102944"/>
    <!-- Oulu Theatre cantilevered concrete volumes -->
    <rect x="65" y="142" width="190" height="92" fill="#b4b0aa" stroke="#fff4e2" stroke-width="1.3"/>
    <rect x="115" y="92" width="76" height="50" fill="#a29e98" stroke="#fff4e2"/>
    <rect x="215" y="128" width="84" height="66" fill="#c2beb8" stroke="#fff4e2"/>
    <rect x="175" y="162" width="110" height="58" fill="#ffbe6b" stroke="#222" stroke-width="1.2"/>
    <!-- Central Library Saari glass book facade -->
    <rect x="335" y="152" width="165" height="90" fill="#b4b0aa" stroke="#fff4e2" stroke-width="1.3"/>
    <rect x="348" y="164" width="138" height="66" fill="#ffbe6b" stroke="#2c3545" stroke-width="1.5"/>
    <text x="170" y="274" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10">OULU THEATRE (1972)</text>
    <text x="418" y="274" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10">LIBRARY SAARI (1982)</text>
  </g>`;

  const [cx, cy] = sh.panels[2];
  const pC = `
  <g transform="translate(${cx}, ${cy + 30})">
    <rect x="20" y="246" width="532" height="44" fill="#102944"/>
    <rect x="90" y="132" width="260" height="114" fill="#a8a49e" stroke="#fff4e2" stroke-width="1.4"/>
    <rect x="310" y="114" width="110" height="86" fill="#bab6b0" stroke="#fff4e2" stroke-width="1.4"/>
    <rect x="110" y="166" width="180" height="48" fill="#ffb85c" stroke="#222"/>
    <line x1="110" y1="190" x2="290" y2="190" stroke="#333" stroke-width="2"/>
    <text x="286" y="305" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">North Pokkitörmä Approach Angle: Stepped Concrete Volumes + Foyer Glow</text>
  </g>`;

  const [dx, dy] = sh.panels[3];
  const pD = `
  <g transform="translate(${dx}, ${dy + 30})">
    <rect x="20" y="232" width="320" height="54" fill="#102944"/>
    <rect x="300" y="196" width="240" height="90" fill="#283344"/>
    <!-- Cantilevered slab over water -->
    <rect x="150" y="132" width="280" height="64" fill="#b4b0aa" stroke="#fff4e2" stroke-width="1.5"/>
    <rect x="320" y="196" width="44" height="36" fill="#7c7872"/>
    <line x1="150" y1="210" x2="300" y2="210" stroke="#5ce1e6" stroke-width="1.5" stroke-dasharray="3,2"/>
    <text x="225" y="226" text-anchor="middle" fill="#5ce1e6" font-family="JetBrains Mono,monospace" font-size="10">CANTILEVER OVER ESTUARY</text>
    <text x="286" y="304" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">Waterfront Cantilever Section (Reflective Curtain Wall + Water)</text>
  </g>`;

  return sh.start + pA + pB + pC + pD + '\n</svg>';
}

function buildCityHallBlueprint(osm, trackPtsM) {
  const sh = blueprintShell(
    'OULU CITY HALL (KAUPUNGINTALO, 1886) — 4-ANGLE ARCHITECTURAL SPEC',
    'HERO LANDMARK 05 • J.E. STENBERG • NEO-RENAISSANCE PALACE',
    'Dimensions: 44×22×18 m | Hallituskatu North Side | Warm Lit Arched Windows'
  );
  const pA = renderPanelOsmPlan(osm, trackPtsM, 14, 48, 85, sh.panels[0], /kaupungintalo/i, 'Hallituskatu (S) • Kirkkokatu (E)');

  const [bx, by] = sh.panels[1];
  const pB = `
  <g transform="translate(${bx}, ${by + 30})">
    <line x1="20" y1="278" x2="552" y2="278" stroke="#5ce1e6" stroke-width="1.5"/>
    <rect x="65" y="148" width="442" height="130" fill="#e2be82" stroke="#fff4e2" stroke-width="1.4"/>
    <polygon points="56,148 516,148 486,102 86,102" fill="#232830" stroke="#9fb0cc"/>
    <!-- Central Portico Risalit -->
    <rect x="224" y="132" width="124" height="146" fill="#ebd09c" stroke="#fff4e2" stroke-width="1.5"/>
    <polygon points="216,132 356,132 286,92" fill="#ebd09c" stroke="#fff4e2" stroke-width="1.5"/>
    ${[92, 134, 176, 244, 278, 312, 378, 420, 462].map(wx => `<rect x="${wx}" y="172" width="20" height="44" rx="10" fill="#ffbe6b" stroke="#5a4526"/>`).join('')}
    <text x="286" y="302" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">South Facade Facing Hallituskatu &amp; Otto Karhi Park (Golden Hour)</text>
  </g>`;

  const [cx, cy] = sh.panels[2];
  const pC = `
  <g transform="translate(${cx}, ${cy + 30})">
    <line x1="20" y1="282" x2="552" y2="282" stroke="#5ce1e6" stroke-width="1.5"/>
    <rect x="175" y="148" width="222" height="134" fill="#e2be82" stroke="#fff4e2" stroke-width="1.4"/>
    <polygon points="168,148 404,148 286,96" fill="#232830" stroke="#9fb0cc"/>
    ${[205, 250, 295, 340].map(wx => `<rect x="${wx}" y="172" width="22" height="46" rx="11" fill="#ffbe6b" stroke="#5a4526"/>`).join('')}
    <text x="286" y="305" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">East Side Elevation Viewed Along Kirkkokatu Approach</text>
  </g>`;

  const [dx, dy] = sh.panels[3];
  const pD = `
  <g transform="translate(${dx}, ${dy + 30})">
    <g transform="translate(40, 46)">
      <text x="0" y="0" fill="#ffd27d" font-family="Inter,sans-serif" font-size="12" font-weight="800">ARCHITECTURAL &amp; BLENDER BUILD NOTES</text>
      <text x="0" y="28" fill="#e2e8f0" font-size="11" font-family="Inter,sans-serif">• Neo-Renaissance wooden civic palace (1886, originally Seurahuone)</text>
      <text x="0" y="52" fill="#e2e8f0" font-size="11" font-family="Inter,sans-serif">• Facade Ochre: #E2BE82 (Roughness 0.72), Dark Metal Roof: #232830</text>
      <text x="0" y="76" fill="#e2e8f0" font-size="11" font-family="Inter,sans-serif">• Central risalit projects 2.5 m south toward Hallituskatu braking zone</text>
      <text x="0" y="100" fill="#e2e8f0" font-size="11" font-family="Inter,sans-serif">• Tall arched second-floor ballroom windows emit warm interior amber</text>
      <text x="0" y="124" fill="#e2e8f0" font-size="11" font-family="Inter,sans-serif">• Blender target: ~280 tris, 3 materials (Ochre, Roof, WarmGlass)</text>
    </g>
  </g>`;

  return sh.start + pA + pB + pC + pD + '\n</svg>';
}

function buildSecondaryLandmarksBlueprint(osm, trackPtsM) {
  const sh = blueprintShell(
    'SECONDARY LANDMARKS: LYSEO, FRANZÉN PARK, LINNANSAARI &amp; ROTUAARI',
    'HERO LANDMARKS 06 • SKYLINE &amp; CORRIDOR ANCHORS AROUND ROUTE #1',
    '4 Quadrant Architectural Silhouettes &amp; Placement Notes'
  );
  // Overwrite panel labels cleanly
  const [ax, ay] = sh.panels[0];
  const [bx, by] = sh.panels[1];
  const [cx, cy] = sh.panels[2];
  const [dx, dy] = sh.panels[3];

  const pA = renderPanelOsmPlan(osm, trackPtsM, 80, 175, 78, sh.panels[0], /suomen pankki|lyseo/i, 'Oulun Lyseo &amp; Franzén Park');

  const pB = `
  <g transform="translate(${bx}, ${by + 30})">
    <line x1="20" y1="268" x2="552" y2="268" stroke="#5ce1e6" stroke-width="1.4"/>
    <rect x="85" y="156" width="380" height="112" fill="#dfd4ba" stroke="#fff4e2" stroke-width="1.3"/>
    <polygon points="78,156 472,156 452,114 98,114" fill="#2c3340" stroke="#9fb0cc"/>
    <rect x="242" y="140" width="68" height="128" fill="#ebe1cb" stroke="#fff4e2"/>
    <text x="286" y="294" text-anchor="middle" fill="#ffd27d" font-family="Inter,sans-serif" font-size="11" font-weight="700">Oulun Lyseo Historic Gymnasium (Linnankatu South)</text>
  </g>`;

  const pC = `
  <g transform="translate(${cx}, ${cy + 30})">
    <rect x="20" y="252" width="532" height="36" fill="#102944"/>
    <!-- Linnansaari bastion + round white Tahtitorni + Merikoski arches -->
    <rect x="40" y="218" width="492" height="16" fill="#706d67" stroke="#cbd5e1"/>
    <rect x="115" y="182" width="120" height="36" fill="#63605b" stroke="#cbd5e1"/>
    <rect x="148" y="138" width="54" height="44" fill="#eceae4" stroke="#fff"/>
    <path d="M148,138 A27,22 0 0,1 202,138 Z" fill="#468571" stroke="#8ad4bc"/>
    <text x="286" y="305" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">Linnansaari Castle Ruins, Tähtitorni Café &amp; Merikoski Bridges (Pokkitörmä Vista)</text>
  </g>`;

  const pD = `
  <g transform="translate(${dx}, ${dy + 30})">
    <line x1="20" y1="268" x2="552" y2="268" stroke="#5ce1e6" stroke-width="1.4"/>
    <rect x="262" y="214" width="48" height="54" fill="#6d6a66" stroke="#cbd5e1"/>
    <circle cx="286" cy="176" r="40" fill="#e8e5dc" stroke="#fff4e2" stroke-width="1.6"/>
    <text x="286" y="296" text-anchor="middle" fill="#ffd27d" font-family="Inter,sans-serif" font-size="11" font-weight="700">Rotuaarin Pallo (2.3m Granite Sphere) &amp; Valkea Stage</text>
  </g>`;

  return sh.start + pA + pB + pC + pD + '\n</svg>';
}

function buildUrbanKitBlueprint() {
  const sh = blueprintShell(
    'OULU MODULAR URBAN KIT, TRACK CROSS-SECTION &amp; INSTANCED PROPS',
    'CORRIDOR ARCHITECTURE • 60 FPS INSTANCING &amp; MATERIAL BUDGET SPEC',
    'Road: 12.0 m | Sidewalk: 2.4 m | Barriers: ±6.65 m | Total Scene: &lt; 65k Tris'
  );
  const [ax, ay] = sh.panels[0];
  const [bx, by] = sh.panels[1];
  const [cx, cy] = sh.panels[2];
  const [dx, dy] = sh.panels[3];

  const pA = `
  <g transform="translate(${ax}, ${ay + 30})">
    <line x1="16" y1="274" x2="556" y2="274" stroke="#5ce1e6" stroke-width="1.4"/>
    ${[
      [40, 110, '#d9b06b', '19c Ochre'],
      [170, 126, '#a4563d', 'Red Brick'],
      [300, 138, '#dad3c4', 'Functionalist'],
      [430, 152, '#47576b', 'Modern Glass'],
    ].map(([x, bh, col, lbl]) => `
      <rect x="${x}" y="${274 - bh}" width="102" height="${bh}" fill="${col}" stroke="#fff4e2" stroke-width="1.2"/>
      <rect x="${x + 14}" y="${274 - bh + 22}" width="74" height="14" fill="#ffb85c" opacity="0.85"/>
      <rect x="${x + 14}" y="${274 - bh + 48}" width="74" height="14" fill="#ffb85c" opacity="0.85"/>
      <text x="${x + 51}" y="294" text-anchor="middle" fill="#cbd5e1" font-family="JetBrains Mono,monospace" font-size="9.5">${lbl}</text>
    `).join('')}
  </g>`;

  const pB = `
  <g transform="translate(${bx}, ${by + 30})">
    <!-- 12m Road + Curbs + Barriers Cross-Section -->
    <rect x="40" y="206" width="76" height="36" fill="#57534e" stroke="#cbd5e1"/>
    <rect x="116" y="216" width="340" height="26" fill="#23262e" stroke="#9fb0cc"/>
    <rect x="456" y="206" width="76" height="36" fill="#57534e" stroke="#cbd5e1"/>
    <!-- Jersey barriers -->
    <rect x="96" y="174" width="16" height="32" fill="#8b8882" stroke="#fff"/>
    <rect x="460" y="174" width="16" height="32" fill="#8b8882" stroke="#fff"/>
    <line x1="116" y1="256" x2="456" y2="256" stroke="#ffae42" stroke-width="1.8" marker-end="url(#arrowAmber)"/>
    <text x="286" y="274" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="11" font-weight="700">12.0 m ASPHALT (halfWidth = 6.0 m)</text>
    <text x="286" y="156" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">Barriers at ±6.65 m • Physics Clamp at ±4.95 m • Sidewalk +0.14 m</text>
  </g>`;

  const pC = `
  <g transform="translate(${cx}, ${cy + 30})">
    <line x1="30" y1="276" x2="542" y2="276" stroke="#5ce1e6" stroke-width="1.4"/>
    <rect x="96" y="104" width="18" height="172" fill="#2d323c" stroke="#9fb0cc"/>
    <rect x="458" y="104" width="18" height="172" fill="#2d323c" stroke="#9fb0cc"/>
    <rect x="86" y="96" width="400" height="32" fill="#e0471f" stroke="#fff4e2" stroke-width="1.4"/>
    ${[210, 248, 286, 324, 362].map(lx => `<circle cx="${lx}" cy="138" r="7" fill="#ffae42" stroke="#fff"/>`).join('')}
    <text x="286" y="116" text-anchor="middle" fill="#ffffff" font-family="Inter,sans-serif" font-size="12" font-weight="800">OULU STREET GP • KAUPPATORI START</text>
    <text x="286" y="302" text-anchor="middle" fill="#cbd5e1" font-family="Inter,sans-serif" font-size="11">Start/Finish Steel Truss Gantry (15.2 m span, 5.7 m clearance)</text>
  </g>`;

  const pD = `
  <g transform="translate(${dx}, ${dy + 30})">
    <line x1="20" y1="276" x2="552" y2="276" stroke="#5ce1e6" stroke-width="1.4"/>
    <!-- Birch Tree -->
    <rect x="112" y="180" width="12" height="96" fill="#d4cfc7"/>
    <circle cx="118" cy="144" r="44" fill="#637d32" stroke="#a3be68" stroke-width="1.4"/>
    <text x="118" y="298" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10">Prop_Tree (149x)</text>
    <!-- Streetlamp -->
    <rect x="282" y="92" width="8" height="184" fill="#323741"/>
    <rect x="282" y="92" width="48" height="8" fill="#323741"/>
    <rect x="312" y="100" width="18" height="7" fill="#ffbe55"/>
    <text x="295" y="298" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10">Prop_Lamp (92x)</text>
    <!-- Bollard -->
    <rect x="446" y="230" width="16" height="46" fill="#3a3028" stroke="#9fb0cc"/>
    <text x="454" y="298" text-anchor="middle" fill="#ffd27d" font-family="JetBrains Mono,monospace" font-size="10">Prop_Bollard (28x)</text>
  </g>`;

  return sh.start + pA + pB + pC + pD + '\n</svg>';
}

async function writeSvg(name, content) {
  await fs.writeFile(path.join(OUT_DOCS, name), content, 'utf8');
  await fs.writeFile(path.join(OUT_ART, name), content, 'utf8');
  console.log(`[SVG] Wrote ${name} (${Math.round(content.length / 1024)} KB)`);
}

async function main() {
  await fs.mkdir(OUT_DOCS, { recursive: true });
  await fs.mkdir(OUT_ART, { recursive: true });

  const osm = JSON.parse(await fs.readFile(OSM_PATH, 'utf8'));
  const meta = JSON.parse(await fs.readFile(META_PATH, 'utf8'));
  const trackPtsM = meta.points.map((p) => t2m(p.pos));

  await writeSvg('map_00_master_circuit.svg', buildMasterMap(osm, trackPtsM, meta));

  await writeSvg('map_01_sector1_waterfront.svg', buildSectorMap(osm, trackPtsM, {
    kicker: 'SECTOR 1 (0 – 440 m) • WATERFRONT LAUNCH',
    title: 'Kauppatori &amp; Torinranta Start/Finish Straight',
    subtitle: 'Rantakatu (T9 -&gt; Start Gantry -&gt; T1 Ojakatu) • Landmarks: Kauppahalli, Toripolliisi, Granaries, Oulu Theatre',
    bbox: [-480, -140, -110, 300],
    cones: [
      { origin: [-285, 30], p1: [-435, 165], p2: [-395, 255], label: 'Estuary Sightline (Theatre &amp; Library)' },
    ],
    annotations: [
      { mx: -343, my: -14, title: 'KAUPPAHALLI (1901)', sub: 'Neo-Gothic Brick • Twin Turrets', color: '#ffd27d' },
      { mx: -315, my: 6, title: 'TORIPOLLIISI &amp; PLAZA', sub: 'Bronze Statue + Granary Row', color: '#ffd27d' },
      { mx: -415, my: 180, title: 'OULU THEATRE &amp; SAARI', sub: 'Brutalist Concrete Over Water', color: '#5ce1e6' },
      { mx: -294, my: 11, title: 'START / FINISH GANTRY', sub: '15.2 m Span • 5 Start Lights', color: '#ff5e4d' },
    ],
  }));

  await writeSvg('map_02_sector2_pokkitorma_cathedral.svg', buildSectorMap(osm, trackPtsM, {
    kicker: 'SECTOR 2 (440 – 1,010 m) • MONUMENTAL HERITAGE',
    title: 'Pokkitörmä S-Bend &amp; Linnankatu Cathedral Straight',
    subtitle: 'Elevation +2.0m -&gt; +5.5m • Landmarks: Pokkitörmä Vista, Oulun Lyseo, Franzén Park, Oulu Cathedral',
    bbox: [-210, 80, 390, 480],
    cones: [
      { origin: [-49, 298], p1: [-190, 465], p2: [-95, 465], label: 'North Vista: Linnansaari &amp; Merikoski Bridges' },
    ],
    annotations: [
      { mx: 199, my: 160, title: 'OULU CATHEDRAL (1832)', sub: '56.5 m Copper Spire • +5.5 m', color: '#ffd27d' },
      { mx: 94, my: 195, title: 'FRANZÉN PARK &amp; LYSEO', sub: 'Birch Canopy + Long Shadows', color: '#7ee787' },
      { mx: -160, my: 455, title: 'LINNANSAARI &amp; CASTLE', sub: 'Horizon Silhouette Backdrop', color: '#5ce1e6' },
    ],
  }));

  await writeSvg('map_03_sector3_uusikatu_cityhall.svg', buildSectorMap(osm, trackPtsM, {
    kicker: 'SECTOR 3 (1,010 – 1,500 m) • CIVIC CHICANE',
    title: 'Uusikatu Boulevard &amp; Oulu City Hall Technical Sector',
    subtitle: 'Heavy Braking T5/T6/T7 • Landmarks: Otto Karhi Park, Hallituspuisto, Oulu City Hall (1886)',
    bbox: [-80, -140, 390, 150],
    annotations: [
      { mx: 14, my: 50, title: 'OULU CITY HALL (1886)', sub: 'Neo-Renaissance Ochre Palace', color: '#ffd27d' },
      { mx: 136, my: -39, title: 'OTTO KARHI PARK', sub: '40+ Instanced Birch Trees', color: '#7ee787' },
      { mx: 233, my: -96, title: 'T6 HEAVY BRAKING', sub: '205 -&gt; 62 km/h • 90° Right', color: '#ff5e4d' },
    ],
  }));

  await writeSvg('map_04_sector4_rotuaari_saaristonkatu.svg', buildSectorMap(osm, trackPtsM, {
    kicker: 'SECTOR 4 (1,500 – 2,008 m) • SUNSET SEAFRONT PLUNGE',
    title: 'Rotuaari Edge &amp; Saaristonkatu Descent to Torinranta',
    subtitle: 'Downhill +3.6m -&gt; +1.6m • Direct WNW Sunset Glare Corridor Toward Gulf of Bothnia',
    bbox: [-400, -240, 20, 120],
    cones: [
      { origin: [-206, -186], p1: [-380, -65], p2: [-335, -110], label: 'Direct Sunset Glare Down Saaristonkatu' },
    ],
    annotations: [
      { mx: -47, my: -115, title: 'ROTUAARI &amp; VALKEA', sub: 'Rotuaarin Pallo Plaza Edge', color: '#ffd27d' },
      { mx: -206, my: -186, title: 'T8 SAARISTONKATU', sub: '90° Right Into Sunset Canyon', color: '#ff5e4d' },
      { mx: -355, my: -87, title: 'T9 FINAL WATERFRONT', sub: 'Apex Kerb Onto Rantakatu', color: '#ff5e4d' },
    ],
  }));

  await writeSvg('map_05_telemetry_elevation_speed.svg', buildTelemetrySvg(meta));
  await writeSvg('bldg_01_cathedral_angles.svg', buildCathedralBlueprint(osm, trackPtsM));
  await writeSvg('bldg_02_market_hall_angles.svg', buildMarketHallBlueprint(osm, trackPtsM));
  await writeSvg('bldg_03_torinranta_granaries_angles.svg', buildGranariesBlueprint(osm, trackPtsM));
  await writeSvg('bldg_04_theatre_library_angles.svg', buildTheatreLibraryBlueprint(osm, trackPtsM));
  await writeSvg('bldg_05_city_hall_angles.svg', buildCityHallBlueprint(osm, trackPtsM));
  await writeSvg('bldg_06_secondary_landmarks_angles.svg', buildSecondaryLandmarksBlueprint(osm, trackPtsM));
  await writeSvg('bldg_07_urban_kit_and_props_angles.svg', buildUrbanKitBlueprint());

  console.log('[SVGs] All 13 SVGs generated cleanly.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
