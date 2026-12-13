// Account linking (shared login foundation). PROVISIONAL, additive only.
//
// One person can link their account here to their account in a PEER app (drones, talkgroup), per tenant.
// The shared tenant key is the tenant SLUG. Rules:
//   - Existing email/password logins are untouched. A link never signs anyone in or out, and never changes a
//     password, role or membership. Removing or revoking a link only removes the link.
//   - Linking is explicit: the signed-in person starts it and confirms it with a consent tick on BOTH sides.
//   - Per-tenant consent: a tenant owner must switch linking on for each peer app before any member can link.
//   - Proof: a short-lived HS256 token signed with ACCOUNT_LINK_SECRET (shared by search and drones, env only).
//       request  (here)  → token { purpose:'account-link', iss:<me>, aud:<peer>, sub, email, tenant, jti=<link id> }
//       accept   (peer)  → peer records an ACTIVE link and returns { purpose:'account-link-confirm', iss:<peer>,
//                          aud:<me>, ref=<jti>, sub, email, tenant }
//       confirm  (here)  → the pending link becomes ACTIVE with the peer's tenant + subject.
//     talkgroup's side of this handshake belongs to PoC Radio (poc-radio); until it publishes its contract a
//     talkgroup link stays 'pending'.
'use strict';
const crypto = require('crypto');
const jwt = require('./jwt-hs256');

const PEER_APPS = ['search', 'drones', 'talkgroup'];
const LINK_TTL_S = 600;
const trimSlash = (u) => String(u).replace(/[/]+$/, '');

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_links (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      person_email TEXT,
      peer_app TEXT NOT NULL,
      peer_tenant_key TEXT,
      peer_subject TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','revoked')),
      consented_at TEXT,
      verified_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_account_links_user ON account_links(user_id, tenant_id);
    CREATE TABLE IF NOT EXISTS account_link_consent (
      tenant_id TEXT NOT NULL,
      peer_app TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      consented_by TEXT,
      consented_at TEXT,
      PRIMARY KEY (tenant_id, peer_app)
    );
  `);
}

function linkConfig(env = process.env) {
  const secret = env.ACCOUNT_LINK_SECRET || '';
  const urls = {
    search: env.PEER_URL_SEARCH || 'https://search.wispayr.online',
    drones: env.PEER_URL_DRONES || 'https://drones.wispayr.online',
    talkgroup: env.PEER_URL_TALKGROUP || '',        // PoC Radio has not published an accept URL yet
  };
  return { enabled: secret.length >= 32, secret, urls };
}

function makeAccountLinks(db, { appId, env = process.env, now = () => Date.now() } = {}) {
  if (!PEER_APPS.includes(appId)) throw new Error('unknown app id');
  initSchema(db);
  const iso = () => new Date(now()).toISOString();
  const peers = PEER_APPS.filter((a) => a !== appId);
  const err = (status, message) => Object.assign(new Error(message), { status });
  const checkPeer = (p) => { if (!peers.includes(p)) throw err(400, 'unknown peer app'); return p; };

  const q = {
    consent: db.prepare('SELECT peer_app, enabled, consented_by, consented_at FROM account_link_consent WHERE tenant_id = ?'),
    consentOne: db.prepare('SELECT enabled FROM account_link_consent WHERE tenant_id = ? AND peer_app = ?'),
    setConsent: db.prepare(`INSERT INTO account_link_consent (tenant_id, peer_app, enabled, consented_by, consented_at) VALUES (?,?,?,?,?)
      ON CONFLICT(tenant_id, peer_app) DO UPDATE SET enabled = excluded.enabled, consented_by = excluded.consented_by, consented_at = excluded.consented_at`),
    linksOf: db.prepare("SELECT * FROM account_links WHERE user_id = ? AND tenant_id = ? AND status != 'revoked' ORDER BY created_at"),
    get: db.prepare('SELECT * FROM account_links WHERE id = ?'),
    openFor: db.prepare("SELECT * FROM account_links WHERE user_id = ? AND tenant_id = ? AND peer_app = ? AND status != 'revoked'"),
    insert: db.prepare('INSERT INTO account_links (id, tenant_id, user_id, person_email, peer_app, peer_tenant_key, peer_subject, status, consented_at, verified_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'),
    activate: db.prepare("UPDATE account_links SET status = 'active', peer_tenant_key = ?, peer_subject = ?, verified_at = ?, updated_at = ? WHERE id = ?"),
    revoke: db.prepare("UPDATE account_links SET status = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?"),
  };

  const tenantAllows = (tenantId, peer) => !!(q.consentOne.get(String(tenantId), peer) || {}).enabled;
  const cfg = () => { const c = linkConfig(env); if (!c.enabled) throw err(503, 'account linking is not configured'); return c; };
  // who = { tenant_id, tenant_slug, user_id, email }
  const subjectOf = (who) => appId + ':' + who.user_id;

  return {
    appId, peers,
    status(who) {
      const consent = Object.fromEntries(peers.map((p) => [p, { enabled: false }]));
      for (const r of q.consent.all(String(who.tenant_id))) if (consent[r.peer_app]) consent[r.peer_app] = { enabled: !!r.enabled, consented_by: r.consented_by, consented_at: r.consented_at };
      return { configured: linkConfig(env).enabled, tenant: who.tenant_slug, consent, links: q.linksOf.all(String(who.user_id), String(who.tenant_id)) };
    },
    setTenantConsent(who, peer, enabled) {
      checkPeer(peer);
      q.setConsent.run(String(who.tenant_id), peer, enabled ? 1 : 0, who.email || String(who.user_id), iso());
      return this.status(who).consent[peer];
    },
    activeLink(who, peer) {
      const r = q.openFor.get(String(who.user_id), String(who.tenant_id), peer);
      return r && r.status === 'active' ? r : null;
    },
    /** Start a link from here. Returns the token to hand to the peer and where to open it. */
    request(who, peer, { consent } = {}) {
      checkPeer(peer);
      if (consent !== true) throw err(400, 'consent required');
      if (!tenantAllows(who.tenant_id, peer)) throw err(403, 'your organisation owner has not switched on linking to ' + peer);
      const c = cfg();
      const existing = q.openFor.get(String(who.user_id), String(who.tenant_id), peer);
      if (existing && existing.status === 'active') throw err(409, 'already linked');
      const id = existing ? existing.id : crypto.randomUUID();
      if (!existing) q.insert.run(id, String(who.tenant_id), String(who.user_id), who.email || null, peer, null, null, 'pending', iso(), null, iso(), iso());
      const t = Math.floor(now() / 1000);
      const token = jwt.sign({ purpose: 'account-link', iss: appId, aud: peer, sub: subjectOf(who), email: who.email || undefined,
        tenant: who.tenant_slug, jti: id, iat: t, exp: t + LINK_TTL_S }, c.secret);
      const base = c.urls[peer];
      return { link_id: id, status: 'pending', token, accept_url: base ? trimSlash(base) + '/account/link' : null,
        note: base ? null : peer + ' has not published its link-accept page yet; the link stays pending' };
    },
    /** A peer's request token arrives here (the person is signed in here). Records an ACTIVE link and returns the confirm token for the peer. */
    accept(who, token, { consent } = {}) {
      if (consent !== true) throw err(400, 'consent required');
      const c = cfg();
      let p;
      try { p = jwt.verify(token, c.secret, { aud: appId, iss: peers, now: now() }); } catch (e) { throw err(400, 'link token rejected: ' + e.message); }
      if (p.purpose !== 'account-link' || !p.jti || !p.tenant || !p.sub) throw err(400, 'link token rejected: wrong purpose');
      if (!tenantAllows(who.tenant_id, p.iss)) throw err(403, 'your organisation owner has not switched on linking to ' + p.iss);
      const existing = q.openFor.get(String(who.user_id), String(who.tenant_id), p.iss);
      let id;
      if (existing) { id = existing.id; q.activate.run(p.tenant, p.sub, iso(), iso(), id); }
      else { id = crypto.randomUUID(); q.insert.run(id, String(who.tenant_id), String(who.user_id), who.email || null, p.iss, p.tenant, p.sub, 'active', iso(), iso(), iso(), iso()); }
      const t = Math.floor(now() / 1000);
      const confirm = jwt.sign({ purpose: 'account-link-confirm', iss: appId, aud: p.iss, ref: p.jti, sub: subjectOf(who), email: who.email || undefined,
        tenant: who.tenant_slug, iat: t, exp: t + LINK_TTL_S }, c.secret);
      const base = c.urls[p.iss];
      return { link: q.get.get(id), confirm_token: confirm, confirm_url: base ? trimSlash(base) + '/account/link' : null };
    },
    /** The peer's confirm token comes back here: the pending link this person started becomes ACTIVE. */
    confirm(who, token) {
      const c = cfg();
      let p;
      try { p = jwt.verify(token, c.secret, { aud: appId, iss: peers, now: now() }); } catch (e) { throw err(400, 'confirm token rejected: ' + e.message); }
      if (p.purpose !== 'account-link-confirm' || !p.ref) throw err(400, 'confirm token rejected: wrong purpose');
      const row = q.get.get(String(p.ref));
      if (!row || row.user_id !== String(who.user_id) || row.tenant_id !== String(who.tenant_id) || row.peer_app !== p.iss || row.status === 'revoked') throw err(404, 'no matching pending link');
      q.activate.run(p.tenant, p.sub, iso(), iso(), row.id);
      return q.get.get(row.id);
    },
    revoke(who, id, { isOwner = false } = {}) {
      const row = q.get.get(String(id));
      if (!row || row.tenant_id !== String(who.tenant_id) || (row.user_id !== String(who.user_id) && !isOwner)) throw err(404, 'link not found');
      q.revoke.run(iso(), iso(), row.id);
      return q.get.get(row.id);
    },
  };
}

module.exports = { makeAccountLinks, linkConfig, initSchema, PEER_APPS, LINK_TTL_S };
