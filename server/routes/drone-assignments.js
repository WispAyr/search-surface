// Assign drones-admin slots to search operations and watch their live feed.
//   GET    /api/search/drone-ops/slots                         tenant's drones (no secrets)
//   GET    /api/search/drone-ops/operations/:opId/assignments  active assignments + live state/position
//   POST   /api/search/drone-ops/operations/:opId/assignments  { slot_slug, target_type, target_id, pilot, notes }
//   DELETE /api/search/drone-ops/assignments/:id               stand the drone down
//   GET    /api/search/drone-ops/assignments/:id/hls/:file     live HLS via server-side proxy
const express = require('express');
const { operations, zones, teams } = require('../search-db');
const { attachTenant, requireTenant } = require('../tenant-middleware');
const fleet = require('../drone/drones-admin');
const { assignments } = require('../drone/assign-db');
const { missions } = require('../drone/db');

const router = express.Router();
router.use(attachTenant);

function ownsOp(req, res, opId) {
  const t = operations.getTenantId(opId);
  if (!t || t !== req.tenant.id) { res.status(404).json({ error: 'Operation not found' }); return false; }
  return true;
}
function dronesTenant(req, res) {
  const t = fleet.dronesTenantFor(req.tenant.id);
  if (!t) { res.status(503).json({ error: 'This search account is not linked to a drones account yet', link_required: true }); return null; }
  return t;
}
const err = (res, e) => res.status(e.status || e.response?.status || 502).json({ error: e.message });

router.get('/slots', requireTenant, async (req, res) => {
  const t = dronesTenant(req, res); if (!t) return;
  try { res.json({ slots: await fleet.listSlots(t) }); } catch (e) { err(res, e); }
});

router.get('/operations/:opId/assignments', requireTenant, async (req, res) => {
  if (!ownsOp(req, res, req.params.opId)) return;
  const list = assignments.list(req.params.opId, { includeEnded: req.query.all === '1' });
  let slots = [];
  const t = fleet.dronesTenantFor(req.tenant.id);
  if (t && fleet.configured()) { try { slots = await fleet.listSlots(t); } catch { /* show assignments without live state */ } }
  res.json({
    linked: !!t && fleet.configured(),
    assignments: list.map((a) => {
      const s = slots.find((x) => x.slug === a.slot_slug);
      return { ...a, live: s ? !!s.is_live : null, position: s?.position || null, portrait: s?.portrait || null, hls_url: '/api/search/drone-ops/assignments/' + a.id + '/hls/index.m3u8' };
    }),
  });
});

router.post('/operations/:opId/assignments', requireTenant, async (req, res) => {
  if (!ownsOp(req, res, req.params.opId)) return;
  if (req.tenant.role === 'viewer') return res.status(403).json({ error: 'Viewers cannot assign drones' });
  const t = dronesTenant(req, res); if (!t) return;
  const b = req.body || {};
  try {
    const slots = await fleet.listSlots(t);
    const slot = slots.find((s) => s.slug === b.slot_slug);
    if (!slot) return res.status(404).json({ error: 'Drone not found in your drones account' });
    const type = ['operation', 'zone', 'team', 'mission'].includes(b.target_type) ? b.target_type : 'operation';
    if (type !== 'operation') {
      const lookup = type === 'zone' ? zones.get(b.target_id) : type === 'team' ? teams.get(b.target_id) : missions.get(b.target_id);
      if (!lookup || lookup.operation_id !== req.params.opId) return res.status(400).json({ error: type + ' not in this operation' });
    }
    const a = assignments.create({ operation_id: req.params.opId, slot_slug: slot.slug, slot_name: slot.name, target_type: type, target_id: type === 'operation' ? null : b.target_id, pilot: b.pilot, notes: b.notes, created_by: req.tenant.email });
    res.status(201).json({ assignment: a });
  } catch (e) { err(res, e); }
});

function assignmentForTenant(req, res) {
  const a = assignments.get(req.params.id);
  if (!a || operations.getTenantId(a.operation_id) !== req.tenant.id) { res.status(404).json({ error: 'Assignment not found' }); return null; }
  return a;
}

router.delete('/assignments/:id', requireTenant, (req, res) => {
  const a = assignmentForTenant(req, res); if (!a) return;
  if (req.tenant.role === 'viewer') return res.status(403).json({ error: 'Viewers cannot change assignments' });
  res.json({ assignment: assignments.end(a.id) });
});

router.get('/assignments/:id/hls/:file', requireTenant, (req, res) => {
  const a = assignmentForTenant(req, res); if (!a) return;
  if (!a.active) return res.status(410).json({ error: 'Assignment ended' });
  const t = dronesTenant(req, res); if (!t) return;
  fleet.pipeHls(a.slot_slug, t, String(req.params.file), res);
});

module.exports = router;
