'use strict';
// node --test test/   (from server/)
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { makeAccountLinks } = require('../lib/account-links');
const jwt = require('../lib/jwt-hs256');
const { mintEmbedToken, embedConfig, sameOrigin, MAX_TTL_S } = require('../lib/talkgroup-embed');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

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

// ── Embed token: WispAyr/poc-radio docs/embed-token-contract.md (PR #95) ──
const kp = crypto.generateKeyPairSync('ed25519');
const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tg-')), 'k.pem');
fs.writeFileSync(keyFile, kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const tgEnv = { TALKGROUP_EMBED_KEY_FILE: keyFile, TALKGROUP_EMBED_KID: 'search-2026-12' };
const decode = (tok) => { const [h, b, sig] = tok.split('.'); return { head: JSON.parse(Buffer.from(h, 'base64url')), body: JSON.parse(Buffer.from(b, 'base64url')),
  ok: crypto.verify(null, Buffer.from(h + '.' + b), kp.publicKey, Buffer.from(sig, 'base64url')) }; };

test('embed token is an EdDSA JWT with kid and the contract claims; exp - iat <= 60 even if asked for more', () => {
  const out = mintEmbedToken({ id: 'u-1', name: 'Alice' }, { tenant: 'wispayr', env: { ...tgEnv, TALKGROUP_EMBED_TTL_S: '900' } });
  const t = decode(out.token);
  assert.ok(t.ok, 'signature verifies with the public key');
  assert.deepEqual(t.head, { alg: 'EdDSA', typ: 'JWT', kid: 'search-2026-12' });
  assert.equal(t.body.iss, 'search.wispayr.online'); assert.equal(t.body.aud, 'talkgroup.tech'); assert.equal(t.body.sub, 'u-1');
  assert.equal(t.body.tenant, 'wispayr'); assert.equal(t.body.name, 'Alice'); assert.equal(t.body.scope, 'listen talk sos map calls');
  assert.equal(t.body.origin, 'https://search.wispayr.online');
  assert.ok(Number.isInteger(t.body.iat) && t.body.exp - t.body.iat <= MAX_TTL_S && MAX_TTL_S === 60);
  assert.ok(t.body.jti.length >= 8 && t.body.jti.length <= 128);
  assert.notEqual(mintEmbedToken({ id: 'u-1' }, { tenant: 'wispayr', env: tgEnv }).claims.jti, out.claims.jti, 'jti unique per mint');
  assert.ok(!out.token.includes('PRIVATE'));
});

test('scope and talkgroups come from env; unknown scopes are dropped', () => {
  const t = decode(mintEmbedToken({ id: 'u-1' }, { tenant: 'wispayr', env: { ...tgEnv, TALKGROUP_EMBED_SCOPE: 'listen talk admin', TALKGROUP_EMBED_TALKGROUPS: 'Wispayr All, Ops' } }).token);
  assert.equal(t.body.scope, 'listen talk'); assert.deepEqual(t.body.talkgroups, ['Wispayr All', 'Ops']);
});

test('embed is off without a key or kid, refuses a non-Ed25519 key, and needs a tenant', () => {
  assert.equal(embedConfig({}).enabled, false);
  assert.equal(embedConfig({ TALKGROUP_EMBED_KEY_FILE: keyFile }).enabled, false, 'kid is required');
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal(embedConfig({ TALKGROUP_EMBED_KEY_PEM: rsa, TALKGROUP_EMBED_KID: 'x' }).enabled, false);
  assert.equal(embedConfig({ TALKGROUP_EMBED_KEY_PEM: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), TALKGROUP_EMBED_KID: 'x' }).enabled, true);
  assert.throws(() => mintEmbedToken({ id: 'u-1' }, { env: {} }), (e) => e.status === 503);
  assert.throws(() => mintEmbedToken({ id: 'u-1' }, { env: tgEnv, tenant: '' }), (e) => e.status === 409);
  assert.equal(embedConfig({}).zelloEnabled, true, 'global kill switch only'); assert.equal(embedConfig({ ZELLO_PANEL: '0' }).zelloEnabled, false);
});

test('mint endpoint CSRF guard: same origin or no Origin passes, a foreign Origin is refused', () => {
  assert.equal(sameOrigin({ headers: { host: 'search.wispayr.online' } }), true);
  assert.equal(sameOrigin({ headers: { host: 'search.wispayr.online', origin: 'https://search.wispayr.online' } }), true);
  assert.equal(sameOrigin({ headers: { host: 'search.wispayr.online', origin: 'https://evil.example' } }), false);
});
