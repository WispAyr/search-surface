'use strict';
// Per-incident talkgroups against a MOCK talkgroup server that enforces poc-radio's host-token contract
// (docs/embed-incident-talkgroups.md): EdDSA + kid, aud talkgroup.tech, ttl <= 60, scope talkgroups:manage, single-use jti.
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { makeIncidents } = require('../lib/talkgroup-incidents');
const { mintEmbedToken } = require('../lib/talkgroup-embed');

const kp = crypto.generateKeyPairSync('ed25519');
const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tgi-')), 'k.pem');
fs.writeFileSync(keyFile, kp.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const baseEnv = { TALKGROUP_EMBED_KEY_FILE: keyFile, TALKGROUP_EMBED_KID: 'search-2026-12', TALKGROUP_INCIDENTS: '1' };

const servers = [];
after(() => { for (const s of servers) { if (s.closeAllConnections) s.closeAllConnections(); s.close(); } });
// ── mock talkgroup ──
function mockServer() {
  const st = { calls: [], tgs: new Map(), jtis: new Set(), linked: new Set(['u-alice']), cap: 50, down: false, nameTaken: new Set(), seq: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (st.down) return reply(503, { error: 'down' });
      const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      if (!m) return reply(401, { code: 'invalid_token' });
      const [h, b, s] = m[1].split('.');
      const head = JSON.parse(Buffer.from(h, 'base64url')); const claims = JSON.parse(Buffer.from(b, 'base64url'));
      if (!crypto.verify(null, Buffer.from(h + '.' + b), kp.publicKey, Buffer.from(s, 'base64url'))) return reply(401, { code: 'bad_signature' });
      if (head.alg !== 'EdDSA' || head.kid !== 'search-2026-12') return reply(401, { code: 'unknown_kid' });
      if (claims.aud !== 'talkgroup.tech') return reply(401, { code: 'wrong_audience' });
      if (claims.exp - claims.iat > 60) return reply(401, { code: 'ttl_too_long' });
      if (st.jtis.has(claims.jti) || String(claims.jti).length < 8) return reply(401, { code: 'replayed' });
      st.jtis.add(claims.jti);
      if (!String(claims.scope).split(' ').includes('talkgroups:manage')) return reply(403, { code: 'scope_not_allowed' });
      const body = raw ? JSON.parse(raw) : {};
      st.calls.push({ method: req.method, url: req.url, body, sub: claims.sub, tenant: claims.tenant, iss: claims.iss });
      const u = decodeURIComponent(req.url);
      if (req.method === 'POST' && req.url === '/api/v1/embed/talkgroups') {
        if (body.tenant !== claims.tenant) return reply(403, { code: 'tenant_mismatch' });
        if (!/^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9._~-]{1,96}$/.test(body.external_ref || '')) return reply(400, { code: 'invalid_external_ref' });
        if (!body.name || !body.owner_sub) return reply(400, { code: 'invalid_request' });
        if (!st.linked.has(body.owner_sub)) return reply(403, { code: 'user_not_linked' });
        const ex = st.tgs.get(body.external_ref);
        if (ex) return ex.archived ? reply(409, { code: 'talkgroup_archived', talkgroup_id: ex.talkgroup_id }) : reply(200, { ...ex, created: false });
        if ([...st.tgs.values()].filter((t) => !t.archived).length >= st.cap) return reply(409, { code: 'incident_cap_reached', cap: st.cap, active: st.cap });
        let name = body.name; const adj = [...st.tgs.values()].some((t) => t.name === name) || st.nameTaken.has(name);
        if (adj) name += ' [a1b2c3]';
        const tg = { talkgroup_id: 'tg-' + (++st.seq), external_ref: body.external_ref, tenant: body.tenant, name, owner_sub: body.owner_sub, archived: false, archived_at: null };
        st.tgs.set(body.external_ref, tg);
        return reply(201, { ...tg, created: true, ...(adj ? { name_adjusted: true } : {}) });
      }
      const mm = /^\/api\/v1\/embed\/talkgroups\/([^/]+)(\/archive)?$/.exec(req.url);
      if (mm) {
        const ref = decodeURIComponent(mm[1]);
        const tg = [...st.tgs.values()].find((t) => t.external_ref === ref || t.talkgroup_id === ref);
        if (!tg) return reply(404, { code: 'not_found' });
        if (req.method === 'PATCH') { if (tg.archived) return reply(409, { code: 'talkgroup_archived' }); tg.name = body.name; return reply(200, { ...tg, created: false }); }
        if (req.method === 'POST' && mm[2]) { tg.archived = true; tg.archived_at = tg.archived_at || new Date().toISOString(); return reply(200, { ...tg }); }
      }
      return reply(404, { code: 'not_found' });
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ st, server, url: 'http://127.0.0.1:' + server.address().port })));
}

function setup(envExtra = {}, mock) {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT, talkgroup_incidents INTEGER NOT NULL DEFAULT 0);" +
    "CREATE TABLE tenant_users (id TEXT PRIMARY KEY, tenant_id TEXT, email TEXT);" +
    "CREATE TABLE search_operations (id TEXT PRIMARY KEY, tenant_id TEXT, name TEXT, status TEXT DEFAULT 'planning', created_by TEXT, created_at TEXT);" +
    "INSERT INTO tenants VALUES ('t1','wispayr',1),('t2','other',0);" +
    "INSERT INTO tenant_users VALUES ('u-alice','t1','alice@example.org'),('u-bob','t1','bob@example.org');");
  let t = 1000000;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const env = { ...baseEnv, TALKGROUP_API_URL: mock.url, ...envExtra };
  const inc = makeIncidents(db, { env, now: clock.now, log: { warn() {} } });
  const addOp = (id, name, who = 'alice@example.org', tenant = 't1', status = 'planning') => db.prepare('INSERT INTO search_operations (id, tenant_id, name, status, created_by, created_at) VALUES (?,?,?,?,?,?)').run(id, tenant, name, status, who, '2026-12-13');
  const op = (id) => db.prepare('SELECT * FROM search_operations WHERE id = ?').get(id);
  const drain = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); let ran = 0, n; do { n = (await inc.runDue({ limit: 50 })).ran; ran += n; } while (n); return ran; };
  return { db, inc, clock, addOp, op, drain };
}

test('create on operation create: host token follows the contract, talkgroup_id stored, panel claim set', async () => {
  const mock = await mockServer(); const { inc, addOp, op, drain } = setup({}, mock);
  addOp('op-1', 'Op Heron'); inc.onCreated(op('op-1'), { user_id: 'u-alice', email: 'alice@example.org' });
  assert.equal(op('op-1').talkgroup_status, 'pending');
  await drain();
  const o = op('op-1');
  assert.equal(o.talkgroup_status, 'ready'); assert.equal(o.talkgroup_id, 'tg-1'); assert.equal(o.talkgroup_name, 'Op Heron'); assert.equal(o.talkgroup_owner_sub, 'u-alice'); assert.equal(o.talkgroup_tenant, 'wispayr');
  const c = mock.st.calls[0];
  assert.deepEqual(c.body, { tenant: 'wispayr', external_ref: 'search:op-1', name: 'Op Heron', owner_sub: 'u-alice' });
  assert.equal(c.sub, 'search-service'); assert.equal(c.iss, 'search.wispayr.online'); assert.equal(c.tenant, 'wispayr');
  assert.deepEqual(inc.panelClaim(o), { talkgroup_id: 'tg-1', tenant: 'wispayr' });
  assert.equal(inc.describe(o).status, 'ready'); assert.equal(inc.describe(o).queued, 0);
  mock.server.close();
});

test('every request uses a fresh single-use jti (the mock refuses a replay)', async () => {
  const mock = await mockServer(); const { inc, addOp, op, drain } = setup({}, mock);
  addOp('a', 'A'); addOp('b', 'B'); inc.onCreated(op('a'), { user_id: 'u-alice' }); inc.onCreated(op('b'), { user_id: 'u-alice' });
  await drain();
  assert.equal(op('a').talkgroup_status, 'ready'); assert.equal(op('b').talkgroup_status, 'ready');
  assert.equal(mock.st.jtis.size, 2);
  mock.server.close();
});

test('name clash: the returned (adjusted) name and id are what we keep', async () => {
  const mock = await mockServer(); const { inc, addOp, op, drain } = setup({}, mock);
  addOp('a', 'Same'); addOp('b', 'Same'); inc.onCreated(op('a'), { user_id: 'u-alice' }); await drain(); inc.onCreated(op('b'), { user_id: 'u-alice' }); await drain();
  assert.equal(op('a').talkgroup_name, 'Same'); assert.equal(op('b').talkgroup_name, 'Same [a1b2c3]'); assert.notEqual(op('a').talkgroup_id, op('b').talkgroup_id);
  mock.server.close();
});

test('rename -> PATCH by url-encoded external_ref; close -> archive; nothing is ever DELETEd', async () => {
  const mock = await mockServer(); const { inc, addOp, op, db, drain } = setup({}, mock);
  addOp('op-9', 'Old'); inc.onCreated(op('op-9'), { user_id: 'u-alice' }); await drain();
  db.prepare("UPDATE search_operations SET name = 'New name' WHERE id = 'op-9'").run(); inc.onRenamed(op('op-9')); await drain();
  assert.equal(op('op-9').talkgroup_name, 'New name');
  db.prepare("UPDATE search_operations SET status = 'stood_down' WHERE id = 'op-9'").run(); inc.onClosed(op('op-9')); inc.onClosed(op('op-9')); await drain();
  assert.equal(op('op-9').talkgroup_status, 'archived'); assert.equal(inc.panelClaim(op('op-9')), null);
  assert.deepEqual(mock.st.calls.map((c) => c.method + ' ' + c.url), ['POST /api/v1/embed/talkgroups', 'PATCH /api/v1/embed/talkgroups/search%3Aop-9', 'POST /api/v1/embed/talkgroups/search%3Aop-9/archive']);
  assert.ok(!mock.st.calls.some((c) => c.method === 'DELETE'));
  inc.onRenamed(op('op-9')); await drain(); assert.equal(mock.st.calls.length, 3, 'no calls once archived');
  mock.server.close();
});

test('deleting the operation archives its talkgroup via a self-contained job', async () => {
  const mock = await mockServer(); const { inc, addOp, op, db, drain } = setup({}, mock);
  addOp('gone', 'Gone'); inc.onCreated(op('gone'), { user_id: 'u-alice' }); await drain();
  inc.onDeleting({ id: 'gone' }); db.prepare("DELETE FROM search_operations WHERE id = 'gone'").run(); await drain();
  assert.equal(mock.st.tgs.get('search:gone').archived, true); assert.equal(mock.st.calls.length, 2);
  mock.server.close();
});

test('talkgroup down: the operation is unaffected, the job is queued and retried with exponential backoff, then catches up', async () => {
  const mock = await mockServer(); const { inc, addOp, op, db, clock, drain } = setup({}, mock);
  mock.st.down = true;
  addOp('op-d', 'Down'); inc.onCreated(op('op-d'), { user_id: 'u-alice' }); await drain();
  assert.equal(op('op-d').status, 'planning'); assert.equal(op('op-d').talkgroup_status, 'pending'); assert.equal(op('op-d').talkgroup_error, 'http_503');
  const job = () => db.prepare('SELECT attempts, next_at FROM talkgroup_incident_jobs').get();
  assert.equal(job().attempts, 1); const t1 = job().next_at - clock.now(); assert.equal(t1, 30000);
  assert.equal(await drain(), 0, 'not due yet');
  clock.advance(30000); await drain(); assert.equal(job().attempts, 2); assert.equal(job().next_at - clock.now(), 60000);
  clock.advance(60000); await drain(); assert.equal(job().next_at - clock.now(), 120000);
  mock.st.down = false; clock.advance(120000); await drain();
  assert.equal(op('op-d').talkgroup_status, 'ready'); assert.equal(db.prepare('SELECT COUNT(*) n FROM talkgroup_incident_jobs').get().n, 0);
  mock.server.close();
});

test('unreachable server (connection refused) is a retry, not an error', async () => {
  const mock = await mockServer(); const { inc, addOp, op, drain } = setup({}, { ...mock, url: 'http://127.0.0.1:1' });
  addOp('x', 'X'); inc.onCreated(op('x'), { user_id: 'u-alice' }); await drain();
  assert.equal(op('x').talkgroup_status, 'pending'); assert.equal(op('x').talkgroup_error, 'network');
  mock.server.close();
});

test('owner not linked: state shown, retried, and recovers once linked; manual retry makes it due now', async () => {
  const mock = await mockServer(); const { inc, addOp, op, clock, drain } = setup({}, mock);
  addOp('op-b', 'Bob op', 'bob@example.org'); inc.onCreated(op('op-b'), { user_id: 'u-bob' }); await drain();
  assert.equal(op('op-b').talkgroup_status, 'owner_not_linked'); assert.equal(op('op-b').talkgroup_error, 'user_not_linked'); assert.equal(inc.panelClaim(op('op-b')), null);
  mock.st.linked.add('u-bob');
  assert.equal(await drain(), 0); assert.equal(inc.retry(op('op-b'), { user_id: 'u-bob' }).ok, true); await drain();
  assert.equal(op('op-b').talkgroup_status, 'ready');
  mock.server.close();
});

test('cap reached: state shown and backed off; archiving another frees the slot', async () => {
  const mock = await mockServer(); const { inc, addOp, op, db, clock, drain } = setup({}, mock);
  mock.st.cap = 1;
  addOp('c1', 'One'); inc.onCreated(op('c1'), { user_id: 'u-alice' }); await drain();
  addOp('c2', 'Two'); inc.onCreated(op('c2'), { user_id: 'u-alice' }); await drain();
  assert.equal(op('c2').talkgroup_status, 'cap_reached'); assert.equal(op('c2').talkgroup_error, 'incident_cap_reached');
  db.prepare("UPDATE search_operations SET status='completed' WHERE id='c1'").run(); inc.onClosed(op('c1')); await drain();
  clock.advance(31000); await drain();
  assert.equal(op('c2').talkgroup_status, 'ready');
  mock.server.close();
});

test('jobs of one operation run in order: a rename queued behind a failing create does not jump ahead', async () => {
  const mock = await mockServer(); const { inc, addOp, op, db, clock, drain } = setup({}, mock);
  mock.st.down = true;
  addOp('o', 'First'); inc.onCreated(op('o'), { user_id: 'u-alice' }); db.prepare("UPDATE search_operations SET name='Second' WHERE id='o'").run(); inc.onRenamed(op('o')); await drain();
  assert.equal(mock.st.calls.length, 0);
  mock.st.down = false; clock.advance(30000); await drain();
  assert.deepEqual(mock.st.calls.map((c) => c.method), ['POST', 'PATCH']); assert.equal(mock.st.calls[0].body.name, 'Second', 'create sends the current name');
  mock.server.close();
});

test('archive 404 (races the very first create on talkgroup) is retried, then succeeds; a persistent 404 is dropped after 5 tries', async () => {
  const mock = await mockServer(); const { inc, addOp, op, db, clock, drain } = setup({}, mock);
  addOp('r', 'Race'); inc.onCreated(op('r'), { user_id: 'u-alice' }); await drain();
  mock.st.tgs.get('search:r').hidden = true; const real = mock.st.tgs.get('search:r'); mock.st.tgs.delete('search:r');
  db.prepare("UPDATE search_operations SET status='stood_down' WHERE id='r'").run(); inc.onClosed(op('r')); await drain();
  assert.equal(op('r').talkgroup_status, 'ready'); assert.equal(db.prepare('SELECT attempts FROM talkgroup_incident_jobs').get().attempts, 1, 'kept for retry');
  mock.st.tgs.set('search:r', real); clock.advance(31000); await drain();
  assert.equal(op('r').talkgroup_status, 'archived');
  addOp('p', 'Gone for good'); inc.onCreated(op('p'), { user_id: 'u-alice' }); await drain(); mock.st.tgs.delete('search:p');
  db.prepare("UPDATE search_operations SET status='completed' WHERE id='p'").run(); inc.onClosed(op('p'));
  for (let i = 0; i < 8; i++) { await drain(); clock.advance(31 * 60 * 1000); }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM talkgroup_incident_jobs').get().n, 0); assert.equal(op('p').talkgroup_error, 'not_found');
  mock.server.close();
});

test('off by default: no env switch, or tenant switch off, or no key -> no jobs and no calls', async () => {
  const mock = await mockServer();
  for (const [envExtra, tenant] of [[{ TALKGROUP_INCIDENTS: '0' }, 't1'], [{}, 't2'], [{ TALKGROUP_EMBED_KID: '' }, 't1']]) {
    const { inc, addOp, op, db, drain } = setup(envExtra, mock);
    addOp('z', 'Z', 'alice@example.org', tenant); inc.onCreated(op('z'), { user_id: 'u-alice' }); await drain();
    assert.equal(op('z').talkgroup_status, null); assert.equal(db.prepare('SELECT COUNT(*) n FROM talkgroup_incident_jobs').get().n, 0);
  }
  assert.equal(mock.st.calls.length, 0);
  mock.server.close();
});

test('panel token for an incident carries talkgroups:[id] and the incident tenant; a plain token has no such claim', () => {
  const t = mintEmbedToken({ id: 'u-alice' }, { tenant: 'wispayr', env: baseEnv, talkgroups: ['tg-1'] });
  assert.deepEqual(t.claims.talkgroups, ['tg-1']); assert.equal(t.claims.scope, 'listen talk sos map calls'); assert.ok(t.claims.exp - t.claims.iat <= 60);
  assert.equal(mintEmbedToken({ id: 'u-alice' }, { tenant: 'wispayr', env: baseEnv }).claims.talkgroups, undefined);
  const withAllow = mintEmbedToken({ id: 'u' }, { tenant: 'wispayr', env: { ...baseEnv, TALKGROUP_EMBED_TALKGROUPS: 'Ops' }, talkgroups: ['tg-1'] });
  assert.deepEqual(withAllow.claims.talkgroups, ['tg-1', 'Ops']);
});

test('backfill: dry run (plan) writes nothing and calls nothing; apply creates only enabled tenants with a resolvable owner', async () => {
  const mock = await mockServer(); const { inc, addOp, op, db, drain } = setup({}, mock);
  addOp('b1', 'Active one', 'alice@example.org', 't1', 'active'); addOp('b2', 'Orphan owner', 'nobody@example.org', 't1', 'planning');
  addOp('b3', 'Other tenant', 'alice@example.org', 't2', 'active'); addOp('b4', 'Closed', 'alice@example.org', 't1', 'completed');
  const before = JSON.stringify(db.prepare('SELECT * FROM search_operations ORDER BY id').all());
  const plan = inc.plan();
  assert.deepEqual(plan.map((p) => [p.op_id, p.owner_sub, p.tenant_enabled]), [['b1', 'u-alice', true], ['b2', null, true], ['b3', null, false]]);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM search_operations ORDER BY id').all()), before); assert.equal(mock.st.calls.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM talkgroup_incident_jobs').get().n, 0);
  const r = inc.backfill(); await drain();
  assert.deepEqual(r.queued, ['b1']); assert.deepEqual(r.skipped.map((s) => s.reason).sort(), ['owner_unknown', 'tenant_off']);
  assert.equal(op('b1').talkgroup_status, 'ready'); assert.equal(op('b3').talkgroup_status, null); assert.equal(op('b4').talkgroup_status, null);
  assert.equal(mock.st.calls.length, 1);
  mock.server.close();
});
