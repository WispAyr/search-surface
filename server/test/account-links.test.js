'use strict';
// node --test test/   (from server/)
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { makeAccountLinks } = require('../lib/account-links');
const jwt = require('../lib/jwt-hs256');
const { mintEmbedToken, embedConfig, MAX_TTL_S } = require('../lib/talkgroup-embed');

const SECRET = 'x'.repeat(48);
const env = { ACCOUNT_LINK_SECRET: SECRET };
const alice = { tenant_id: 't-1', tenant_slug: 'wispayr', user_id: 'u-1', email: 'alice@example.org' };
const aliceDrones = { tenant_id: 7, tenant_slug: 'wispayr', user_id: 3, email: 'alice@example.org' };

function apps() {
  const search = makeAccountLinks(new Database(':memory:'), { appId: 'search', env });
  const drones = makeAccountLinks(new Database(':memory:'), { appId: 'drones', env });
  return { search, drones };
}

test('linking needs the tenant owner to switch it on first', () => {
  const { search } = apps();
  assert.throws(() => search.request(alice, 'drones', { consent: true }), (e) => e.status === 403);
});

test('linking needs the person to tick consent', () => {
  const { search } = apps();
  search.setTenantConsent(alice, 'drones', true);
  assert.throws(() => search.request(alice, 'drones', {}), (e) => e.status === 400);
});

test('full handshake search -> drones -> search makes both sides active', () => {
  const { search, drones } = apps();
  search.setTenantConsent(alice, 'drones', true);
  drones.setTenantConsent(aliceDrones, 'search', true);
  const req = search.request(alice, 'drones', { consent: true });
  assert.equal(req.status, 'pending');
  assert.equal(req.accept_url, 'https://drones.wispayr.online/account/link');
  const acc = drones.accept(aliceDrones, req.token, { consent: true });
  assert.equal(acc.link.status, 'active');
  assert.equal(acc.link.peer_app, 'search');
  assert.equal(acc.link.peer_tenant_key, 'wispayr');
  assert.equal(acc.link.peer_subject, 'search:u-1');
  const done = search.confirm(alice, acc.confirm_token);
  assert.equal(done.status, 'active');
  assert.equal(done.peer_subject, 'drones:3');
  assert.ok(search.activeLink(alice, 'drones'));
});

test('a token for another audience, a forged token and an expired token are refused', () => {
  const { search, drones } = apps();
  search.setTenantConsent(alice, 'drones', true); search.setTenantConsent(alice, 'talkgroup', true);
  drones.setTenantConsent(aliceDrones, 'search', true);
  const tg = search.request(alice, 'talkgroup', { consent: true });
  assert.throws(() => drones.accept(aliceDrones, tg.token, { consent: true }), /wrong audience/);
  const forged = jwt.sign({ purpose: 'account-link', iss: 'search', aud: 'drones', sub: 'search:u-9', tenant: 'x', jti: 'j', exp: Math.floor(Date.now() / 1000) + 60 }, 'y'.repeat(48));
  assert.throws(() => drones.accept(aliceDrones, forged, { consent: true }), /bad signature/);
  const old = jwt.sign({ purpose: 'account-link', iss: 'search', aud: 'drones', sub: 'search:u-1', tenant: 'wispayr', jti: 'j', exp: Math.floor(Date.now() / 1000) - 120 }, SECRET);
  assert.throws(() => drones.accept(aliceDrones, old, { consent: true }), /expired/);
});

test('a confirm token cannot activate somebody else\'s link', () => {
  const { search, drones } = apps();
  search.setTenantConsent(alice, 'drones', true); drones.setTenantConsent(aliceDrones, 'search', true);
  const req = search.request(alice, 'drones', { consent: true });
  const acc = drones.accept(aliceDrones, req.token, { consent: true });
  const bob = { ...alice, user_id: 'u-2', email: 'bob@example.org' };
  assert.throws(() => search.confirm(bob, acc.confirm_token), (e) => e.status === 404);
});

test('talkgroup links stay pending (PoC Radio has not published its accept page)', () => {
  const { search } = apps();
  search.setTenantConsent(alice, 'talkgroup', true);
  const r = search.request(alice, 'talkgroup', { consent: true });
  assert.equal(r.status, 'pending'); assert.equal(r.accept_url, null);
  assert.equal(search.activeLink(alice, 'talkgroup'), null);
});

test('revoke removes the link and nothing else', () => {
  const { search, drones } = apps();
  search.setTenantConsent(alice, 'drones', true); drones.setTenantConsent(aliceDrones, 'search', true);
  const req = search.request(alice, 'drones', { consent: true });
  search.confirm(alice, drones.accept(aliceDrones, req.token, { consent: true }).confirm_token);
  const id = search.activeLink(alice, 'drones').id;
  assert.equal(search.revoke(alice, id).status, 'revoked');
  assert.equal(search.activeLink(alice, 'drones'), null);
});

test('linking is off without ACCOUNT_LINK_SECRET', () => {
  const s = makeAccountLinks(new Database(':memory:'), { appId: 'search', env: {} });
  s.setTenantConsent(alice, 'drones', true);
  assert.throws(() => s.request(alice, 'drones', { consent: true }), (e) => e.status === 503);
});

const tgEnv = { TALKGROUP_EMBED_SECRET: 'e'.repeat(40), TALKGROUP_PANEL_URL: 'https://ptt.talkgroup.tech/embed' };
const ctx = { id: 't-1', slug: 'wispayr', user_id: 'u-1', email: 'alice@example.org', role: 'owner', display_name: 'Alice' };

test('embed token follows the provisional contract and lives <= 5 minutes', () => {
  const out = mintEmbedToken(ctx, { env: { ...tgEnv, TALKGROUP_EMBED_TTL_S: '9999' }, operationId: 'op-1' });
  const p = jwt.verify(out.token, tgEnv.TALKGROUP_EMBED_SECRET, { aud: 'talkgroup', iss: 'search' });
  assert.equal(p.sub, 'search:u-1'); assert.equal(p.tenant, 'wispayr'); assert.deepEqual(p.ctx, { operation_id: 'op-1' });
  assert.ok(p.exp - p.iat <= MAX_TTL_S); assert.ok(p.jti);
  assert.equal(p.tg_tenant, undefined);
});

test('embed token carries tg_tenant only for an active talkgroup link', () => {
  const pend = mintEmbedToken(ctx, { env: tgEnv, link: { status: 'pending', peer_tenant_key: 'wispayr-tg' } });
  assert.equal(jwt.verify(pend.token, tgEnv.TALKGROUP_EMBED_SECRET).tg_tenant, undefined);
  const act = mintEmbedToken(ctx, { env: tgEnv, link: { status: 'active', peer_tenant_key: 'wispayr-tg' } });
  assert.equal(jwt.verify(act.token, tgEnv.TALKGROUP_EMBED_SECRET).tg_tenant, 'wispayr-tg');
});

test('embed is off without a secret or panel URL, and Zello stays on unless ZELLO_PANEL=0', () => {
  assert.equal(embedConfig({}).enabled, false);
  assert.equal(embedConfig({ TALKGROUP_EMBED_SECRET: 'short', TALKGROUP_PANEL_URL: 'https://a.b' }).enabled, false);
  assert.throws(() => mintEmbedToken(ctx, { env: {} }), (e) => e.status === 503);
  assert.equal(embedConfig({}).zelloEnabled, true);
  assert.equal(embedConfig({ ZELLO_PANEL: '0' }).zelloEnabled, false);
});
