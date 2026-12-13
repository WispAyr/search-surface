// Account links (shared login foundation) and the talkgroup panel embed token.
// Additive: no existing login, session or role behaviour changes. See server/lib/account-links.js.
'use strict';
const express = require('express');
const { db } = require('../db');
const { tenants } = require('../auth-db');
const { requireTenant } = require('../tenant-middleware');
const { makeAccountLinks } = require('../lib/account-links');
const { embedConfig, mintEmbedToken, sameOrigin } = require('../lib/talkgroup-embed');

const links = makeAccountLinks(db, { appId: 'search' });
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
    const out = mintEmbedToken({ id: req.tenant.user_id, name: req.tenant.display_name || null }, { tenant: tgTenant(req, links.activeLink(who(req), 'talkgroup')) });
    res.json({ token: out.token, expires_at: out.expires_at });
  } catch (e) { fail(res, e); }
});

module.exports = { accountLinks, talkgroup, links };
