// Flags waypoints that fall inside the static UK airspace layer search already
// shows on the map (server/data/uk-airspace-static.json). Awareness only: the
// pilot still checks the CAA Drone and Model Aircraft Code, NOTAMs and an
// approved app (e.g. Drone Assist / Altitude Angel) before flying.
const { pointInGeometry } = require('./geo');
let STATIC = null;
function layer() {
  if (!STATIC) { try { STATIC = require('../data/uk-airspace-static.json'); } catch { STATIC = { features: [] }; } }
  return STATIC;
}

function checkAirspace(plan, fc = layer()) {
  const hits = new Map();
  const pts = [plan.takeoff, ...plan.waypoints.map((w) => [w.lon, w.lat])];
  for (const f of fc.features || []) {
    if (pts.some((pt) => pointInGeometry(pt, f.geometry))) {
      const pr = f.properties || {};
      hits.set(pr.name, { name: pr.name, type: pr.type, class: pr.class, lower: pr.lower_limit, upper: pr.upper_limit, authority: pr.controlling_authority });
    }
  }
  const list = [...hits.values()];
  const warnings = list.map((h) => {
    const frz = /ATZ|FRZ|CTR|RPZ|danger|restricted|prohibited/i.test(String(h.type) + ' ' + String(h.name));
    return { level: frz ? 'danger' : 'warn', code: 'airspace', message: 'Inside ' + h.name + (h.type ? ' (' + h.type + (h.class ? ', class ' + h.class : '') + ')' : '') + (h.lower ? ' from ' + h.lower : '') + '. Permission from ' + (h.authority || 'the controlling authority') + ' / an FRZ check is needed before flight.' };
  });
  return { airspace: list, warnings };
}

module.exports = { checkAirspace };
