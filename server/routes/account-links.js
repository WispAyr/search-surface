// Account links (shared login foundation) and the talkgroup panel embed token.
// Additive: no existing login, session or role behaviour changes. See server/lib/account-links.js.
'use strict';
const express = require('express');
const { db } = require('../db');
const { tenants } = require('../auth-db');
const { requireTenant } = require('../tenant-middleware');
const { makeAccountLinks } = require('../lib/account-links');
const { embedConfig, mintEmbedToken, sameOrigin } = require('../lib/talkgroup-embed');
const { makeIncidents } = require('../lib/talkgroup-incidents');

const links = makeAccountLinks(db, { appId: 'search' });
// Per-incident talkgroups (off unless TALKGROUP_INCIDENTS=1 and the tenant's switch is on). The talkgroup tenant for an
// incident is the operator's ACTIVE talkgroup account link, else the organisation's own slug (same rule as the panel token).
const incidents = makeIncidents(db, {
  tgTenantFor: ({ tenant_id, user_id, email }) => {
    const row = db.prepare('SELECT slug FROM tenants WHERE id = ?').get(tenant_id);
    if (!row) return null;
    try { const l = links.activeLink({ tenant_id, tenant_slug: row.slug, user_id, email }, 'talkgroup'); if (l && l.peer_tenant_key) return l.peer_tenant_key; } catch { /* fall through */ }
    return row.slug;
  },
});
const who = (req) => ({ tenant_id: req.tenant.id, tenant_slug: req.tenant.slug, user_id: req.tenant.user_id, email: req.tenant.email });
const isOwner = (req) => req.tenant.role === 'owner' || !!req.tenant.is_platform_admin;
const fail = (res, e) => res.status(e.status || 500).json({ error: e.status ? e.message : 'internal error' });
const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };

const accountLinks = express.Router();
accountLinks.use(noStore, requireTenant);
accountLinks.get('/', (req, res) => res.json(links.status(who(req))));
accountLinks.put('/consent/:peer', (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: 'owner role required' });
  if (req.body?.enabled === true && req.body?.confirm !== true) return res.status(400).json({ error: 'confirm required' });
  try { res.json(links.setTenantConsent(who(req), req.params.peer, req.body?.enabled === true)); } catch (e) { fail(res, e); }
});
accountLinks.post('/request', (req, res) => {
  try { res.json(links.request(who(req), String(req.body?.peer_app || ''), { consent: req.body?.consent })); } catch (e) { fail(res, e); }
});
accountLinks.post('/accept', (req, res) => {
  try { res.json(links.accept(who(req), String(req.body?.token || ''), { consent: req.body?.consent })); } catch (e) { fail(res, e); }
});
accountLinks.post('/confirm', (req, res) => {
  try { res.json({ link: links.confirm(who(req), String(req.body?.token || '')) }); } catch (e) { fail(res, e); }
});
accountLinks.delete('/:id', (req, res) => {
  try { res.json({ link: links.revoke(who(req), req.params.id, { isOwner: isOwner(req) }) }); } catch (e) { fail(res, e); }
});

const talkgroup = express.Router();
talkgroup.use(noStore, requireTenant);
// Talkgroup tenant for this person: their ACTIVE talkgroup account link, else our own slug (the shared tenant key).
const tgTenant = (req, link) => (link && link.peer_tenant_key) || req.tenant.slug;
talkgroup.get('/config', (req, res) => {
  const cfg = embedConfig();
  const link = links.activeLink(who(req), 'talkgroup');
  res.json({ enabled: cfg.enabled, panel_script: cfg.panelScript, host: cfg.issuer, tenant: tgTenant(req, link), zello_enabled: tenants.zelloEnabled(req.tenant.id),
    link: link ? { status: link.status, tenant: link.peer_tenant_key } : null });
});
// The panel's token-url (contract: POST, cookies, returns {"token"}). Session-authenticated, same-origin only, fast.
talkgroup.post('/embed-token', (req, res) => {
  if (!sameOrigin(req)) return res.status(403).json({ error: 'cross-origin request refused' });
  try {
    // ?op=<operationId> (set by the Talkgroup tab on the panel's token-url): open the panel on that incident's talkgroup.
    // The operation must belong to this organisation; an archived or not-yet-created incident just gets a normal token.
    let tenant = tgTenant(req, links.activeLink(who(req), 'talkgroup'));
    let talkgroups = null;
    if (req.query.op) {
      const op = db.prepare('SELECT * FROM search_operations WHERE id = ? AND tenant_id = ?').get(String(req.query.op), req.tenant.id);
      const claim = incidents.panelClaim(op);
      if (claim) { tenant = claim.tenant; talkgroups = [claim.talkgroup_id]; }
    }
    const out = mintEmbedToken({ id: req.tenant.user_id, name: req.tenant.display_name || null }, { tenant, talkgroups });
    res.json({ token: out.token, expires_at: out.expires_at });
  } catch (e) { fail(res, e); }
});

// ── Per-incident talkgroups: state for the Talkgroup tab, manual retry, per-organisation switch ──
talkgroup.get('/incident/:opId', (req, res) => {
  const op = db.prepare('SELECT * FROM search_operations WHERE id = ? AND tenant_id = ?').get(req.params.opId, req.tenant.id);
  if (!op) return res.status(404).json({ error: 'Operation not found' });
  res.json(incidents.describe(op));
});
talkgroup.post('/incident/:opId/retry', (req, res) => {
  if (req.tenant.role === 'viewer') return res.status(403).json({ error: 'Edit access required' });
  const op = db.prepare('SELECT * FROM search_operations WHERE id = ? AND tenant_id = ?').get(req.params.opId, req.tenant.id);
  if (!op) return res.status(404).json({ error: 'Operation not found' });
  const r = incidents.retry(op, req.tenant);
  res.status(r.ok ? 200 : 409).json({ ...r, ...incidents.describe(db.prepare('SELECT * FROM search_operations WHERE id = ?').get(op.id)) });
});
talkgroup.get('/incidents-enabled', (req, res) => {
  res.json({ enabled: tenants.talkgroupIncidents(req.tenant.id), global_on: incidents.globalOn() });
});
talkgroup.put('/incidents-enabled', (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: 'owner role required' });
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled (boolean) required' });
  res.json({ enabled: tenants.setTalkgroupIncidents(req.tenant.id, req.body.enabled), global_on: incidents.globalOn() });
});

module.exports = { accountLinks, talkgroup, links, incidents };
