// Nearest accessible launch ground for a suggested take-off: car parks and
// roads/tracks from OpenStreetMap via the Overpass endpoints search already
// uses (search-helpers overpass(), honouring OVERPASS_URLS / OVERPASS_PROXY).
const cache = new Map();
const R = 6371008.8, rad = Math.PI / 180;
function distM(a, b) { const x = (b[0] - a[0]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad), y = (b[1] - a[1]) * rad; return Math.hypot(x, y) * R; }

// Rank: car park > track/service > minor road. Picks the closest node, with a
// 60 m preference bonus for car parks.
async function nearestAccess(lonlat, radiusM = 400, runOverpass) {
  const key = lonlat[0].toFixed(4) + ',' + lonlat[1].toFixed(4) + ',' + radiusM;
  if (cache.has(key)) return cache.get(key);
  const op = runOverpass || require('../search-helpers').overpass;
  const [lon, lat] = lonlat, r = Math.round(radiusM);
  const q = '[out:json][timeout:20];(way(around:' + r + ',' + lat + ',' + lon + ')[highway~"^(track|service|unclassified|residential|tertiary|secondary|living_street)$"];way(around:' + r + ',' + lat + ',' + lon + ')[amenity=parking];node(around:' + r + ',' + lat + ',' + lon + ')[amenity=parking];);out geom 60;';
  const data = await op(q, 20000);
  let best = null;
  for (const el of data?.elements || []) {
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

module.exports = { nearestAccess };
