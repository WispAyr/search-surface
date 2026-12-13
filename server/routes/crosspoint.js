// Owner switch for the search.<tenant>.ops Crosspoint feed (see server/lib/crosspoint-search-ops.js). Off by default.
'use strict';
const express = require('express');
const { db } = require('../db');
const { requireTenant } = require('../tenant-middleware');
const { makeConsent, configFromEnv, channelName } = require('../lib/crosspoint-search-ops');

const consent = makeConsent(db);
const router = express.Router();
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, requireTenant);

router.get('/search-ops', (req, res) => {
  const cfg = configFromEnv();
  res.json({ channel: channelName(req.tenant.slug), publisher_on: !!cfg, allowlisted: !!cfg && cfg.tenants.includes(req.tenant.slug), ...consent.get(req.tenant.id) });
});
router.put('/search-ops', (req, res) => {
  if (!(req.tenant.role === 'owner' || req.tenant.is_platform_admin)) return res.status(403).json({ error: 'owner role required' });
  const enabled = req.body?.enabled === true;
  if (enabled && req.body?.confirm !== true) return res.status(400).json({ error: 'confirm required' });
  consent.set(req.tenant.id, enabled, req.tenant.email);
  res.json(consent.get(req.tenant.id));
});
module.exports = router;
