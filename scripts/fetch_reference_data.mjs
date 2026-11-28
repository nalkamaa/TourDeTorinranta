import fs from 'node:fs/promises';
import path from 'node:path';

const PROJECT_ROOT = path.resolve('c:/Puuha/OuluRace');
const DATA_DIR = path.join(PROJECT_ROOT, 'docs/scene-plan/data');
const REFS_DIR = path.join(PROJECT_ROOT, 'docs/scene-plan/images/refs');
const ARTIFACT_REFS_DIR = 'C:/Users/nalka/.gemini/antigravity/brain/afcdc255-4e64-4516-af40-a8b4b49c228a/scene_plan_assets/refs';

const UA = 'OuluRacePlan/1.0 (https://github.com/oulu-race; local-dev-research)';
const LAT0 = 65.0132;
const LON0 = 25.4715;
const M_LAT = 111480.0;
const M_LON = 111320.0 * Math.cos((LAT0 * Math.PI) / 180);

function toMetric(lat, lon) {
  return [
    Math.round((lon - LON0) * M_LON * 100) / 100,
    Math.round((lat - LAT0) * M_LAT * 100) / 100,
  ];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (i === retries - 1) throw err;
      await sleep(700 * (i + 1));
    }
  }
}

async function fetchBinary(url, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 5000) throw new Error(`Too small (${buf.length} bytes)`);
      return buf;
    } catch (err) {
      if (i === retries - 1) throw err;
      await sleep(800 * (i + 1));
    }
  }
}

async function pullOSM() {
  console.log('[OSM] Fetching bounding box 25.455,65.0075,25.483,65.0195 ...');
  const url = 'https://api.openstreetmap.org/api/0.6/map?bbox=25.455,65.0075,25.483,65.0195';
  const raw = await fetchJson(url);
  await fs.writeFile(path.join(DATA_DIR, 'oulu_osm.json'), JSON.stringify(raw));

  const nodes = new Map();
  for (const el of raw.elements) {
    if (el.type === 'node') {
      nodes.set(el.id, toMetric(el.lat, el.lon));
    }
  }

  const buildings = [];
  const parks = [];
  const waters = [];
  const roads = [];

  for (const el of raw.elements) {
    if (el.type !== 'way' || !el.nodes || el.nodes.length < 2) continue;
    const tags = el.tags || {};
    const pts = [];
    for (const nid of el.nodes) {
      const p = nodes.get(nid);
      if (p) pts.push(p);
    }
    if (pts.length < 2) continue;

    if (tags.building && pts.length >= 3) {
      let cx = 0;
      let cy = 0;
      for (const p of pts) {
        cx += p[0];
        cy += p[1];
      }
      cx /= pts.length;
      cy /= pts.length;
      buildings.push({
        id: el.id,
        name: tags.name || '',
        building: tags.building,
        levels: tags['building:levels'] ? Number(tags['building:levels']) : null,
        height: tags.height ? parseFloat(tags.height) : null,
        roofShape: tags['roof:shape'] || null,
        street: tags['addr:street'] || null,
        centroid: [Math.round(cx * 10) / 10, Math.round(cy * 10) / 10],
        pts,
      });
    } else if (
      (tags.leisure === 'park' || tags.landuse === 'grass' || tags.place === 'square' || tags.highway === 'pedestrian' && tags.area === 'yes') &&
      pts.length >= 3
    ) {
      parks.push({
        id: el.id,
        name: tags.name || tags.leisure || tags.landuse || 'plaza',
        kind: tags.leisure || tags.landuse || tags.place || 'plaza',
        pts,
      });
    } else if (tags.natural === 'water' || tags.waterway === 'riverbank' || tags.natural === 'coastline') {
      waters.push({
        id: el.id,
        name: tags.name || '',
        kind: tags.natural || tags.waterway,
        pts,
      });
    } else if (tags.highway && ['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street', 'pedestrian', 'footway', 'cycleway'].includes(tags.highway)) {
      roads.push({
        id: el.id,
        name: tags.name || '',
        highway: tags.highway,
        bridge: tags.bridge === 'yes',
        pts,
      });
    }
  }

  const parsed = {
    origin: { lat: LAT0, lon: LON0, mLat: M_LAT, mLon: M_LON },
    counts: {
      buildings: buildings.length,
      namedBuildings: buildings.filter((b) => b.name).length,
      parks: parks.length,
      waters: waters.length,
      roads: roads.length,
    },
    buildings,
    parks,
    waters,
    roads,
  };

  await fs.writeFile(path.join(DATA_DIR, 'oulu_osm_parsed.json'), JSON.stringify(parsed));
  console.log('[OSM] Parsed:', parsed.counts);
  const heroNames = buildings.filter((b) => b.name).map((b) => `${b.name} (${b.centroid[0]}, ${b.centroid[1]})`);
  console.log('[OSM] Sample named buildings:', heroNames.slice(0, 25).join(' | '));
}

const TARGET_PHOTOS = [
  // Cathedral (3 angles)
  { slug: 'cathedral_tower', group: 'Oulu Cathedral', angle: 'West Bell Tower & Facade', title: 'File:Oulu Cathedral 2020-07-03.jpg', fallback: 'Oulu Cathedral' },
  { slug: 'cathedral_park', group: 'Oulu Cathedral', angle: 'South/Park Perspective', title: 'File:Oulu Cathedral 20180520.jpg', fallback: 'Oulu Cathedral' },
  { slug: 'cathedral_classic', group: 'Oulu Cathedral', angle: 'North-East Approach', title: 'File:Oulu Cathedral.jpg', fallback: 'Oulu Cathedral' },
  // Market Hall, Toripolliisi & Granaries (5 angles)
  { slug: 'markethall_front', group: 'Market Hall & Square', angle: 'East/Rantakatu Main Facade', title: 'File:Oulu Market Hall 20190726.jpg', fallback: 'Oulu Market Hall' },
  { slug: 'markethall_gable', group: 'Market Hall & Square', angle: 'Neo-Gothic Brick Gable & Turrets', title: 'File:Oulu market hall 20051028.jpg', fallback: 'Oulu Market Hall' },
  { slug: 'toripolliisi', group: 'Market Hall & Square', angle: 'Toripolliisi Statue & Granaries', title: 'File:Toripolliisi Rantakatu 6 Oulu 20210525 01.jpg', fallback: 'Toripolliisi' },
  { slug: 'marketsquare_granaries_1', group: 'Market Hall & Square', angle: 'Torinranta Red Granaries Row', title: 'File:Oulu Market Square 20180724 01.jpg', fallback: 'Oulu Market Square' },
  { slug: 'marketsquare_granaries_2', group: 'Market Hall & Square', angle: 'Waterfront Quay & Plinth View', title: 'File:Oulu Market Square 20180724 02.jpg', fallback: 'Oulu Market Square' },
  // Oulu Theatre & Central Library (3 angles)
  { slug: 'theatre_waterfront', group: 'Oulu Theatre & Library', angle: 'Estuary Waterfront Cantilever', title: 'File:Oulu City Theatre 20140209.JPG', fallback: 'Oulu City Theatre' },
  { slug: 'theatre_plaza', group: 'Oulu Theatre & Library', angle: 'Island Plaza Approach', title: 'File:Oulu City Theatre 20140208 01.JPG', fallback: 'Oulu City Theatre' },
  { slug: 'library_saari', group: 'Oulu Theatre & Library', angle: 'Central Library Saari Glass Facade', title: 'File:Oulu City Library 20200409.jpg', fallback: 'Oulu City Library' },
  // City Hall & Otto Karhi Park (3 angles)
  { slug: 'cityhall_front', group: 'Oulu City Hall', angle: 'Hallituskatu Neo-Renaissance Facade', title: 'File:Oulu City Hall 20190530.jpg', fallback: 'Oulu City Hall' },
  { slug: 'cityhall_angle', group: 'Oulu City Hall', angle: 'Kirkkokatu Corner Perspective', title: 'File:Oulu City Hall 20180520.jpg', fallback: 'Oulu City Hall' },
  { slug: 'ottokarhi_park', group: 'Oulu City Hall', angle: 'Otto Karhi Park Green Corridor', title: 'File:Otto Karhi Park Oulu 20240501 01.jpg', fallback: 'Otto Karhi Park Oulu' },
  // Secondary Landmarks (5 angles)
  { slug: 'franzen_park', group: 'Secondary Landmarks', angle: 'Franzen Park & Bust', title: 'File:Franzen Park Oulu 20130602.JPG', fallback: 'Franzen Park Oulu' },
  { slug: 'oulun_lyseo', group: 'Secondary Landmarks', angle: 'Oulun Lyseo Historic School', title: 'File:Oulun Lyseo 20250902.jpg', fallback: 'Oulun lyseo' },
  { slug: 'pokkitorma', group: 'Secondary Landmarks', angle: 'Pokkitorma Ridge & Delta Vista', title: 'File:Pokkitörmä in Oulu 20250620 001.jpg', fallback: 'Pokkitorma Oulu' },
  { slug: 'tahtitorni_castle', group: 'Secondary Landmarks', angle: 'Linnansaari Castle & Tahtitorni', title: 'File:Tahtitorni Oulu 2006 04 02.JPG', fallback: 'Linnansaari Oulu' },
  { slug: 'pikisaari_island', group: 'Secondary Landmarks', angle: 'Pikisaari Historic Wooden Island', title: 'File:Pikisaari 20060402.JPG', fallback: 'Pikisaari Oulu' },
  // Circuit Streets & Rotuaari (7 angles)
  { slug: 'street_rantakatu', group: 'Circuit Streets', angle: 'Rantakatu Waterfront Straight', title: 'File:Rantakatu Oulu 20150405.JPG', fallback: 'Rantakatu Oulu' },
  { slug: 'street_linnankatu', group: 'Circuit Streets', angle: 'Linnankatu Cathedral Corridor', title: 'File:Linnankatu Oulu 20250419.jpg', fallback: 'Linnankatu Oulu' },
  { slug: 'street_uusikatu', group: 'Circuit Streets', angle: 'Uusikatu Multi-Lane Boulevard', title: 'File:Uusikatu 3 Oulu 20181226.jpg', fallback: 'Uusikatu Oulu' },
  { slug: 'street_hallituskatu', group: 'Circuit Streets', angle: 'Hallituskatu Civic Avenue', title: 'File:Hallituskatu Oulu 20160626.jpg', fallback: 'Hallituskatu Oulu' },
  { slug: 'street_torikatu', group: 'Circuit Streets', angle: 'Torikatu Downtown Street', title: 'File:Torikatu Oulu 20240716.jpg', fallback: 'Torikatu Oulu' },
  { slug: 'street_saaristonkatu', group: 'Circuit Streets', angle: 'Saaristonkatu Seafront Approach', title: 'File:Saaristonkatu Oulu 20160526 02.jpg', fallback: 'Saaristonkatu Oulu' },
  { slug: 'rotuaari_plaza', group: 'Circuit Streets', angle: 'Rotuaari Pedestrian Core', title: 'File:Rotuaari Kauppurienakatu Oulu 20240702.jpg', fallback: 'Rotuaari Oulu' },
];

function stripHtml(s) {
  return String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

async function resolveWikiBatch(titles) {
  const joined = titles.map((t) => encodeURIComponent(t)).join('|');
  const url = `https://commons.wikimedia.org/w/api.php?action=query&titles=${joined}&prop=imageinfo&iiprop=url|size|extmetadata&iiurlwidth=960&format=json`;
  const json = await fetchJson(url);
  const pages = Object.values(json.query?.pages || {});
  const byTitle = new Map();
  for (const p of pages) {
    if (p.missing !== undefined || !p.imageinfo || !p.imageinfo[0]) continue;
    const ii = p.imageinfo[0];
    const meta = ii.extmetadata || {};
    byTitle.set(p.title, {
      title: p.title,
      thumbUrl: ii.thumburl || ii.url,
      fullUrl: ii.url,
      width: ii.thumbwidth || ii.width,
      height: ii.thumbheight || ii.height,
      author: stripHtml(meta.Artist?.value || 'Wikimedia Commons contributor'),
      license: stripHtml(meta.LicenseShortName?.value || meta.License?.value || 'CC'),
    });
  }
  return byTitle;
}

async function pullWikimediaPhotos() {
  const manifest = [];
  // Query in batches of 5
  const resolved = new Map();
  for (let i = 0; i < TARGET_PHOTOS.length; i += 5) {
    const batch = TARGET_PHOTOS.slice(i, i + 5).map((p) => p.title);
    const map = await resolveWikiBatch(batch);
    for (const [k, v] of map.entries()) resolved.set(k, v);
    await sleep(350);
  }

  for (const item of TARGET_PHOTOS) {
    let info = resolved.get(item.title);
    if (!info) {
      // Fallback search
      try {
        const sUrl = `https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(item.fallback)}&srnamespace=6&srlimit=3&format=json`;
        const sRes = await fetchJson(sUrl);
        const hits = (sRes.query?.search || []).map((h) => h.title);
        if (hits.length > 0) {
          const rMap = await resolveWikiBatch(hits);
          info = rMap.values().next().value;
        }
        await sleep(350);
      } catch {}
    }
    if (!info || !info.thumbUrl) {
      console.warn(`[Photo] MISS ${item.slug} (${item.title})`);
      continue;
    }

    const filename = `${item.slug}.jpg`;
    try {
      const buf = await fetchBinary(info.thumbUrl);
      const localPath = path.join(REFS_DIR, filename);
      const artPath = path.join(ARTIFACT_REFS_DIR, filename);
      await fs.writeFile(localPath, buf);
      await fs.writeFile(artPath, buf);
      manifest.push({
        slug: item.slug,
        filename,
        group: item.group,
        angle: item.angle,
        wikiTitle: info.title,
        width: info.width,
        height: info.height,
        bytes: buf.length,
        author: info.author,
        license: info.license,
        pageUrl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(info.title.replace(/ /g, '_'))}`,
      });
      console.log(`[Photo] OK ${filename} (${Math.round(buf.length / 1024)} KB)`);
    } catch (err) {
      console.warn(`[Photo] FAIL ${filename}: ${err.message}`);
    }
    await sleep(250);
  }

  // Try VirtualOulu area map from GitHub
  for (const branch of ['master', 'main']) {
    try {
      const buf = await fetchBinary(`https://raw.githubusercontent.com/Oulu-UCC/3D_City_fbx/${branch}/areas_map-3.jpg`, 1);
      await fs.writeFile(path.join(REFS_DIR, 'virtualoulu_areas_map.jpg'), buf);
      await fs.writeFile(path.join(ARTIFACT_REFS_DIR, 'virtualoulu_areas_map.jpg'), buf);
      manifest.push({
        slug: 'virtualoulu_areas_map',
        filename: 'virtualoulu_areas_map.jpg',
        group: 'GIS Coverage',
        angle: 'VirtualOulu 3D Block Coverage Map',
        wikiTitle: 'Oulu-UCC/3D_City_fbx',
        width: 0,
        height: 0,
        bytes: buf.length,
        author: 'UBICOMP, University of Oulu',
        license: 'CC BY',
        pageUrl: 'https://github.com/Oulu-UCC/3D_City_fbx',
      });
      console.log(`[Photo] OK virtualoulu_areas_map.jpg (${Math.round(buf.length / 1024)} KB)`);
      break;
    } catch {}
  }

  await fs.writeFile(path.join(DATA_DIR, 'photo_manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`[Photos] Saved ${manifest.length} verified reference images.`);
}

async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(REFS_DIR, { recursive: true });
  await fs.mkdir(ARTIFACT_REFS_DIR, { recursive: true });
  await pullOSM();
  await pullWikimediaPhotos();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
