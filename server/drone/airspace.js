// Airspace check for drone plans. Data: server/data/uk-airspace-drone.json
// (see its _source block): ATZ / CTR / MATZ / Danger / Restricted / Prohibited
// polygons from the estate UK airspace dataset that drones-admin Preflight
// uses, plus Flight Restriction Zone runway protection zones (5 km x 1 km from
// each threshold, per CAA) built on OurAirports runway thresholds. A protected
// aerodrome's FRZ = its ATZ + RPZs, so ATZ and RPZ hits BLOCK export; Danger,
// CTR and MATZ hits WARN. Falls back to the map's uk-airspace-static.json.
// Awareness only: the pilot still checks the Drone and Model Aircraft Code,
// NOTAMs and an approved FRZ app before flying.
const { pointInGeometry } = require('./geo');

let LAYER = null;
const BLOCK_TYPES = new Set(['ATZ', 'FRZ_RPZ', 'FRZ', 'Prohibited_Area', 'Restricted_Area']);

function bboxOf(geom) {
  let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
  const walk = (x) => { if (typeof x[0] === 'number') { if (x[0] < a) a = x[0]; if (x[0] > c) c = x[0]; if (x[1] < b) b = x[1]; if (x[1] > d) d = x[1]; } else x.forEach(walk); };
  walk(geom.coordinates || []);
  return [a, b, c, d];
}
function prep(fc) {
  return { meta: fc._source || null, features: (fc.features || []).filter((f) => f.geometry).map((f) => ({ f, bb: bboxOf(f.geometry) })) };
}
function layer() {
  if (!LAYER) {
    let fc; try { fc = require('../data/uk-airspace-drone.json'); } catch { try { fc = require('../data/uk-airspace-static.json'); } catch { fc = { features: [] }; } }
    LAYER = prep(fc);
  }
  return LAYER;
}

const R = 6371008.8, rad = Math.PI / 180;
function distM(a, b) { const x = (b[0] - a[0]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad), y = (b[1] - a[1]) * rad; return Math.hypot(x, y) * R; }

// Points to test: launches, every waypoint and samples every ~stepM along each leg.
function samplePoints(plan, stepM = 75) {
  const pts = [];
  for (const l of plan.launches || []) pts.push([l.lon, l.lat]);
  if (!plan.launches?.length && plan.takeoff) pts.push(plan.takeoff);
  const w = plan.waypoints || [];
  for (let i = 0; i < w.length; i++) {
    const p = [w[i].lon, w[i].lat]; pts.push(p);
    const n = w[i + 1]; if (!n || n.part !== w[i].part) continue;
    const q = [n.lon, n.lat], d = distM(p, q), k = Math.floor(d / stepM);
    for (let j = 1; j <= k; j++) pts.push([p[0] + ((q[0] - p[0]) * j) / (k + 1), p[1] + ((q[1] - p[1]) * j) / (k + 1)]);
  }
  return pts;
}

function checkAirspace(plan, fcIn) {
  const L = fcIn ? prep(fcIn) : layer();
  const pts = samplePoints(plan);
  const hits = new Map();
  for (const { f, bb } of L.features) {
    const inBox = pts.filter((p) => p[0] >= bb[0] && p[0] <= bb[2] && p[1] >= bb[1] && p[1] <= bb[3]);
    if (!inBox.length || !inBox.some((p) => pointInGeometry(p, f.geometry))) continue;
    const pr = f.properties || {};
    const key = pr.name + '|' + pr.type;
    hits.set(key, { name: pr.name, type: pr.type, icao: pr.icao || null, class: pr.class, lower: pr.lower_limit, upper: pr.upper_limit, authority: pr.controlling_authority, level: pr.level || (BLOCK_TYPES.has(pr.type) ? 'block' : 'warn'), source: pr.source || null });
  }
  const list = [...hits.values()];
  const blocks = [], warnings = [];
  for (const h of list) {
    const label = h.type === 'FRZ_RPZ' ? h.name + ' (Flight Restriction Zone runway protection zone)' : h.type === 'ATZ' ? h.name + ' (aerodrome traffic zone — part of the FRZ)' : h.name + ' (' + String(h.type).replace(/_/g, ' ') + ')';
    if (h.level === 'block') blocks.push({ code: 'airspace', airspace: h.name, type: h.type, message: 'Route enters ' + label + '. Flying here needs permission from the aerodrome / controlling authority (FRZ: ATC permission via the CAA process).' });
    else warnings.push({ level: 'danger', code: 'airspace', message: 'Route enters ' + label + '. Check activation/NOTAMs and get permission where needed.' });
  }
  return { airspace: list, warnings, blocks, source: L.meta };
}

module.exports = { checkAirspace, samplePoints, BLOCK_TYPES, layerFeatures: () => layer().features.map((x) => x.f) };
