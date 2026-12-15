// Drone mission planner API (tenant-scoped).
//   GET    /api/search/drone/cameras
//   POST   /api/search/drone/plan                      preview a plan (no save)
//   POST   /api/search/drone/export/:fmt               export an unsaved plan
//   GET    /api/search/drone/operations/:opId/missions
//   POST   /api/search/drone/operations/:opId/missions plan + save
//   GET    /api/search/drone/missions/:id
//   PATCH  /api/search/drone/missions/:id              { status }
//   DELETE /api/search/drone/missions/:id
//   GET    /api/search/drone/missions/:id/export/:fmt  kmz | kmz-drone | litchi | kml | gpx  (?part=N, ?drone=K)
//          blocked plans need ?override_reason= (POST: body.override_reason); logged to the audit log
//   GET    /api/search/drone/missions/:id/validate     KMZ structural check per part
const express = require('express');
const { operations, zones, audit } = require('../search-db');
const { attachTenant, requireTenant } = require('../tenant-middleware');
const { planMission, TYPES } = require('../drone/planner');
const { CAMERAS, AIRFRAMES } = require('../drone/camera');
const { buildKmz, validateKmz } = require('../drone/wpml');
const { toLitchiCsv, toKml, toGpx } = require('../drone/exporters');
const { checkAirspace } = require('../drone/airspace');
const xp = require('../drone/crosspoint');
const elevation = require('../drone/elevation');
const lidar = require('../drone/lidar-obstacles');
const wind = require('../drone/wind');
const { nearestAccess } = require('../drone/access');
const { createZip } = require('../drone/zip');
const { missions } = require('../drone/db');

const router = express.Router();
router.use(attachTenant);

function ownsOp(req, res, opId) {
  const t = operations.getTenantId(opId);
  if (!t || t !== req.tenant.id) { res.status(404).json({ error: 'Operation not found' }); return false; }
  return true;
}

// Resolve the geometry input; a zone_id is looked up and tenant-checked.
function resolveInput(req, body) {
  const input = { polygon: body.polygon || null, line: body.line || null, center: body.center || null, points: body.points || null };
  if (body.zone_id) {
    const z = zones.get(body.zone_id);
    if (!z || operations.getTenantId(z.operation_id) !== req.tenant.id) throw Object.assign(new Error('Zone not found'), { status: 404 });
    const g = typeof z.geometry === 'string' ? JSON.parse(z.geometry) : z.geometry;
    const geom = g?.geometry || g;
    if (geom?.type === 'LineString') input.line = geom; else input.polygon = geom;
    if (!body.center && z.datum_lat != null) input.center = [z.datum_lon, z.datum_lat];
  }
  return input;
}

const xpClient = xp.makeClient();

async function buildPlan(req, body) {
  const type = String(body.type || 'grid');
  const input = resolveInput(req, body);
  const plan = await planMission(type, input, body.params || {}, {
    elevation: (pts) => elevation.elevations(pts), elevationSource: elevation.SOURCE,
    // Wind: Crosspoint (METAR/TAF) first; Open-Meteo only as a visible fallback.
    wind: process.env.DRONE_WIND_OFF ? null : (process.env.DRONE_CROSSPOINT_OFF ? (lon, lat, h) => wind.forecast(lon, lat, h) : xp.windProvider(xpClient, (lon, lat, h) => wind.forecast(lon, lat, h))),
    // LiDAR obstacle heights + launch-point line of sight (Scotland; drones-admin). Off without the fleet-link key or with DRONE_LIDAR_OFF.
    obstacles: lidar.configured() ? lidar.provider() : null,
    access: process.env.DRONE_ACCESS_OFF ? null : (ll, r) => nearestAccess(ll, r),
  });
  const air = checkAirspace(plan);
  plan.airspace = air.airspace;
  plan.airspace_source = air.source;
  plan.warnings.push(...air.warnings);
  plan.blocks = [...(plan.blocks || []), ...air.blocks];
  plan.blocked = plan.blocks.length > 0;
  // Crosspoint: warnings + NOTAMs, and the source/age of every input for the UI.
  if (!process.env.DRONE_CROSSPOINT_OFF) await xp.applyExternal(plan, xpClient, air);
  return { plan, input };
}

function sendError(res, e) {
  res.status(e.status || 500).json({ error: e.message || 'failed' });
}

router.get('/cameras', (req, res) => {
  res.json({ cameras: Object.values(CAMERAS), airframes: Object.values(AIRFRAMES).map(({ droneEnumValue, droneSubEnumValue, payloadEnumValue, ...a }) => a), types: TYPES });
});

router.post('/plan', requireTenant, async (req, res) => {
  try {
    if (req.body.operation_id && !ownsOp(req, res, req.body.operation_id)) return;
    const { plan } = await buildPlan(req, req.body || {});
    res.json({ plan });
  } catch (e) { sendError(res, e); }
});

// Blocked plans (RTH reserve, gusts, FRZ/ATZ/restricted airspace) only export
// with an operator override reason (>= 10 chars), which is written to the
// operation's audit log. Returns false when the response has been sent.
function exportGate(req, res, plan, opId, missionId) {
  if (!plan.blocked) return true;
  const reason = String(req.body?.override_reason || req.query.override_reason || '').trim();
  if (reason.length < 10) { res.status(409).json({ error: 'Plan is blocked — export needs an override reason (10+ characters), which is logged.', blocks: plan.blocks }); return false; }
  if (!opId) { res.status(400).json({ error: 'Overriding a blocked plan needs an operation so the override can be logged' }); return false; }
  if (req.tenant.role === 'viewer') { res.status(403).json({ error: 'Viewers cannot override safety blocks' }); return false; }
  audit.log(opId, req.tenant.email || 'operator', 'drone_export_override', { reason: reason.slice(0, 500), mission_id: missionId || null, plan: plan.name, blocks: plan.blocks.map((b) => b.code + (b.airspace ? ':' + b.airspace : '')), fmt: req.params.fmt, part: req.query.part || null, drone: req.query.drone || null });
  return true;
}

function sendExport(res, plan, fmt, part, droneNo) {
  if (fmt === 'kmz-drone') {
    const k = Math.max(1, Number(droneNo) || 1) - 1;
    const idx = (plan.parts || []).map((p, i) => ((p.drone ?? 0) === k ? i : -1)).filter((i) => i >= 0);
    if (!idx.length) return res.status(404).json({ error: 'No parts for that drone' });
    const stem = (plan.name || 'mission').replace(/[^\w.-]+/g, '_').slice(0, 60);
    const entries = [];
    for (const i of idx) {
      const buf = buildKmz(plan, i); const v = validateKmz(buf);
      if (!v.ok) return res.status(500).json({ error: 'Generated KMZ failed validation', part: i + 1, details: v.errors });
      entries.push({ name: stem + '_drone' + (k + 1) + '_part' + (i + 1) + 'of' + plan.parts.length + '.kmz', data: buf });
    }
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', 'attachment; filename="' + stem + '_drone' + (k + 1) + '.zip"');
    return res.send(createZip(entries));
  }
  const base = (plan.name || 'mission').replace(/[^\w.-]+/g, '_').slice(0, 60) + (plan.parts?.length > 1 && part != null ? '_part' + (part + 1) + 'of' + plan.parts.length : '');
  if (fmt === 'kmz') {
    const buf = buildKmz(plan, part ?? 0);
    const v = validateKmz(buf);
    if (!v.ok) return res.status(500).json({ error: 'Generated KMZ failed validation', details: v.errors });
    res.set('Content-Type', 'application/vnd.google-earth.kmz');
    res.set('Content-Disposition', 'attachment; filename="' + base + '.kmz"');
    return res.send(buf);
  }
  if (fmt === 'litchi' || fmt === 'csv') { res.set('Content-Type', 'text/csv'); res.set('Content-Disposition', 'attachment; filename="' + base + '_litchi.csv"'); return res.send(toLitchiCsv(plan, part)); }
  if (fmt === 'kml') { res.set('Content-Type', 'application/vnd.google-earth.kml+xml'); res.set('Content-Disposition', 'attachment; filename="' + base + '.kml"'); return res.send(toKml(plan, part)); }
  if (fmt === 'gpx') { res.set('Content-Type', 'application/gpx+xml'); res.set('Content-Disposition', 'attachment; filename="' + base + '.gpx"'); return res.send(toGpx(plan, part)); }
  res.status(400).json({ error: 'Unknown format' });
}
const partOf = (q) => (q.part != null && q.part !== '' ? Math.max(0, Number(q.part) - 1) : null);

router.post('/export/:fmt', requireTenant, async (req, res) => {
  try {
    if (req.body.operation_id && !ownsOp(req, res, req.body.operation_id)) return;
    const { plan } = await buildPlan(req, req.body || {});
    if (!exportGate(req, res, plan, req.body.operation_id || null, null)) return;
    sendExport(res, plan, req.params.fmt, partOf(req.query), req.query.drone);
  } catch (e) { sendError(res, e); }
});

router.get('/operations/:opId/missions', requireTenant, (req, res) => {
  if (!ownsOp(req, res, req.params.opId)) return;
  res.json({ missions: missions.list(req.params.opId) });
});

router.post('/operations/:opId/missions', requireTenant, async (req, res) => {
  try {
    if (!ownsOp(req, res, req.params.opId)) return;
    if (req.tenant.role === 'viewer') return res.status(403).json({ error: 'Viewers cannot plan missions' });
    const body = req.body || {};
    const { plan, input } = await buildPlan(req, body);
    const m = missions.create({ operation_id: req.params.opId, name: plan.name, type: plan.type, zone_id: body.zone_id, input, params: body.params || {}, plan, created_by: req.tenant.email });
    res.status(201).json({ mission: m });
  } catch (e) { sendError(res, e); }
});

function missionForTenant(req, res) {
  const m = missions.get(req.params.id);
  if (!m || operations.getTenantId(m.operation_id) !== req.tenant.id) { res.status(404).json({ error: 'Mission not found' }); return null; }
  return m;
}

router.get('/missions/:id', requireTenant, (req, res) => { const m = missionForTenant(req, res); if (m) res.json({ mission: m }); });
router.patch('/missions/:id', requireTenant, (req, res) => {
  const m = missionForTenant(req, res); if (!m) return;
  const s = String(req.body?.status || '');
  if (!['planned', 'ready', 'flying', 'flown', 'aborted'].includes(s)) return res.status(400).json({ error: 'bad status' });
  res.json({ mission: missions.setStatus(m.id, s) });
});
router.delete('/missions/:id', requireTenant, (req, res) => {
  const m = missionForTenant(req, res); if (!m) return;
  if (req.tenant.role === 'viewer') return res.status(403).json({ error: 'Viewers cannot delete missions' });
  missions.remove(m.id); res.json({ ok: true });
});
router.get('/missions/:id/export/:fmt', requireTenant, (req, res) => {
  const m = missionForTenant(req, res); if (!m) return;
  try {
    if (!exportGate(req, res, m.plan, m.operation_id, m.id)) return;
    sendExport(res, m.plan, req.params.fmt, partOf(req.query), req.query.drone);
  } catch (e) { sendError(res, e); }
});
router.get('/missions/:id/validate', requireTenant, (req, res) => {
  const m = missionForTenant(req, res); if (!m) return;
  res.json({ parts: (m.plan.parts || [{}]).map((_, i) => ({ part: i + 1, ...validateKmz(buildKmz(m.plan, i)) })) });
});

module.exports = router;
