// Drone mission planner API (tenant-scoped).
//   GET    /api/search/drone/cameras
//   POST   /api/search/drone/plan                      preview a plan (no save)
//   POST   /api/search/drone/export/:fmt               export an unsaved plan
//   GET    /api/search/drone/operations/:opId/missions
//   POST   /api/search/drone/operations/:opId/missions plan + save
//   GET    /api/search/drone/missions/:id
//   PATCH  /api/search/drone/missions/:id              { status }
//   DELETE /api/search/drone/missions/:id
//   GET    /api/search/drone/missions/:id/export/:fmt  kmz | litchi | kml | gpx  (?part=N)
//   GET    /api/search/drone/missions/:id/validate     KMZ structural check per part
const express = require('express');
const { operations, zones } = require('../search-db');
const { attachTenant, requireTenant } = require('../tenant-middleware');
const { planMission, TYPES } = require('../drone/planner');
const { CAMERAS, AIRFRAMES } = require('../drone/camera');
const { buildKmz, validateKmz } = require('../drone/wpml');
const { toLitchiCsv, toKml, toGpx } = require('../drone/exporters');
const { checkAirspace } = require('../drone/airspace');
const elevation = require('../drone/elevation');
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

async function buildPlan(req, body) {
  const type = String(body.type || 'grid');
  const input = resolveInput(req, body);
  const plan = await planMission(type, input, body.params || {}, { elevation: (pts) => elevation.elevations(pts), elevationSource: elevation.SOURCE });
  const air = checkAirspace(plan);
  plan.airspace = air.airspace;
  plan.warnings.push(...air.warnings);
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

function sendExport(res, plan, fmt, part) {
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
    sendExport(res, plan, req.params.fmt, partOf(req.query));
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
  try { sendExport(res, m.plan, req.params.fmt, partOf(req.query)); } catch (e) { sendError(res, e); }
});
router.get('/missions/:id/validate', requireTenant, (req, res) => {
  const m = missionForTenant(req, res); if (!m) return;
  res.json({ parts: (m.plan.parts || [{}]).map((_, i) => ({ part: i + 1, ...validateKmz(buildKmz(m.plan, i)) })) });
});

module.exports = router;
