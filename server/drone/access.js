// Nearest accessible launch ground for a suggested take-off: car parks and
// roads/tracks from OpenStreetMap via Overpass. Uses search's overpass() helper
// first (OVERPASS_URLS / OVERPASS_PROXY); if every configured mirror fails or
// answers with something other than Overpass JSON (e.g. an HTML runtime-error
// page), falls back to DRONE_ACCESS_OVERPASS_URLS (default: VK Maps' public
// Overpass mirror, which answered from big-server when the configured mirrors
// were down on 14 Dec 2026).
const axios = require('axios');

const cache = new Map();
const R = 6371008.8, rad = Math.PI / 180;
function distM(a, b) { const x = (b[0] - a[0]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad), y = (b[1] - a[1]) * rad; return Math.hypot(x, y) * R; }

const FALLBACK_URLS = (process.env.DRONE_ACCESS_OVERPASS_URLS ?? 'https://maps.mail.ru/osm/tools/overpass/api/interpreter').split(',').map((s) => s.trim()).filter(Boolean);
const isOverpassJson = (d) => !!d && typeof d === 'object' && Array.isArray(d.elements);

async function fallbackOverpass(query, timeoutMs = 40000) {
  const errs = [];
  for (const url of FALLBACK_URLS) {
    try {
      const r = await axios.post(url, 'data=' + encodeURIComponent(query), { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'wispayr-search/1.0 (ops@wispayr.online)' }, timeout: timeoutMs });
      if (isOverpassJson(r.data)) return r.data;
      errs.push(new URL(url).host + ': not Overpass JSON');
    } catch (e) { errs.push(new URL(url).host + ': ' + (e.response?.status || e.code || e.message)); }
  }
  throw new Error('fallback overpass failed: ' + (errs.join(', ') || 'no fallback configured'));
}

// Ask the primary helper and the fallback mirror together and use the first
// valid Overpass JSON, so a slow or broken primary doesn't hold up the plan.
// Resolves to Overpass JSON or throws.
async function runQuery(query, primary) {
  const tries = [];
  const prim = Promise.resolve().then(() => (primary || require('../search-helpers').overpass)(query, 20000)).then((d) => { if (!isOverpassJson(d)) throw new Error('overpass returned non-JSON'); return d; });
  tries.push(prim);
  // The fallback mirror is slow and sometimes returns 504; retry it once.
  const fb = async () => { try { return await fallbackOverpass(query, 30000); } catch (e) { await new Promise((r) => setTimeout(r, 1500)); return fallbackOverpass(query, 30000); } };
  if (FALLBACK_URLS.length && !primary) tries.push(fb());
  else if (FALLBACK_URLS.length) tries.push(prim.then(() => null, () => fb()));
  try { return await Promise.any(tries); } catch (agg) { throw new Error((agg.errors || [agg]).map((e) => e && e.message).filter(Boolean).join('; ')); }
}

// Rank: car park > track/service > minor road. Picks the closest node, with a
// 60 m preference bonus for car parks.
// One Overpass query per ~2 km cell (plus a margin), shared by every sector
// centre in that cell, so a multi-launch plan makes one or two requests instead
// of one per sector. Cell data cached 30 min.
const CELL_DEG = 0.02, MARGIN_M = 400, cellCache = new Map();
async function cellElements(lon, lat) {
  const cx = Math.floor(lon / CELL_DEG), cy = Math.floor(lat / CELL_DEG), key = cx + ':' + cy;
  const hit = cellCache.get(key);
  if (hit && Date.now() - hit.ts < 1800000) return hit.p;
  const west = cx * CELL_DEG, south = cy * CELL_DEG, east = west + CELL_DEG, north = south + CELL_DEG;
  const dLat = MARGIN_M / 111320, dLon = MARGIN_M / (111320 * Math.cos(lat * rad));
  const bb = (south - dLat).toFixed(5) + ',' + (west - dLon).toFixed(5) + ',' + (north + dLat).toFixed(5) + ',' + (east + dLon).toFixed(5);
  const q = '[out:json][timeout:25];(way(' + bb + ')[highway~"^(track|service|unclassified|residential|tertiary|secondary|living_street)$"];way(' + bb + ')[amenity=parking];node(' + bb + ')[amenity=parking];);out geom 3000;';
  const p = runQuery(q, null).then((d) => d.elements || []);
  cellCache.set(key, { ts: Date.now(), p });
  p.catch(() => cellCache.delete(key));
  if (cellCache.size > 100) cellCache.delete(cellCache.keys().next().value);
  return p;
}

// Rank: car park > track/service > minor road. Closest node, with a 60 m
// preference bonus for car parks. runOverpass (tests) bypasses the cell cache.
async function nearestAccess(lonlat, radiusM = 400, runOverpass) {
  const key = lonlat[0].toFixed(4) + ',' + lonlat[1].toFixed(4) + ',' + radiusM;
  if (cache.has(key)) return cache.get(key);
  const [lon, lat] = lonlat;
  let elements;
  if (runOverpass) {
    const r = Math.round(radiusM);
    const q = '[out:json][timeout:20];(way(around:' + r + ',' + lat + ',' + lon + ')[highway~"^(track|service|unclassified|residential|tertiary|secondary|living_street)$"];way(around:' + r + ',' + lat + ',' + lon + ')[amenity=parking];node(around:' + r + ',' + lat + ',' + lon + ')[amenity=parking];);out geom 60;';
    elements = (await runQuery(q, runOverpass)).elements || [];
  } else elements = await cellElements(lon, lat);
  let best = null;
  for (const el of elements) {
    const tags = el.tags || {};
    const kind = tags.amenity === 'parking' ? 'parking' : tags.highway || 'access';
    const bonus = kind === 'parking' ? 60 : kind === 'track' || kind === 'service' ? 20 : 0;
    const nodes = el.type === 'node' ? [{ lon: el.lon, lat: el.lat }] : el.geometry || [];
    for (const n of nodes) {
      const d = distM(lonlat, [n.lon, n.lat]);
      if (d > radiusM) continue;
      const score = d - bonus;
      if (!best || score < best.score) best = { lon: n.lon, lat: n.lat, kind, name: tags.name || (kind === 'parking' ? 'Car park' : null), dist_m: Math.round(d), score };
    }
  }
  if (best) delete best.score;
  cache.set(key, best);
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return best;
}

module.exports = { nearestAccess, isOverpassJson, _cache: cache };
