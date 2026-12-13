'use strict';
// Per-organisation Zello switch: migration, owner-only toggle, server-side refusal, global kill switch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zello-'));
const dbPath = path.join(dir, 'search.db');
// A database from before the switch existed: two tenants, only "uses" has Zello configured.
{
  const pre = new Database(dbPath);
  pre.exec("CREATE TABLE search_operations (id TEXT PRIMARY KEY);" +
    "CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, plan TEXT DEFAULT 'free', created_at TEXT NOT NULL);" +
    "CREATE TABLE tenant_settings (tenant_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT, encrypted INTEGER DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (tenant_id, key));" +
    "INSERT INTO tenants VALUES ('t-uses','uses','Uses Zello','free','2026-01-01'),('t-none','none','No Zello','free','2026-01-01');" +
    "INSERT INTO tenant_settings VALUES ('t-uses','zello.config','{}',0,'2026-01-01'),('t-none','slack.config','{}',0,'2026-01-01');");
  pre.close();
}
process.env.DATABASE_PATH = dbPath;
delete process.env.ZELLO_PANEL;
const { tenants } = require('../auth-db');
const express = require('express');
const zelloRoutes = require('../routes/zello');

function app(tenant) {
  const a = express(); a.use(express.json());
  a.use((req, _res, next) => { req.tenant = tenant; next(); });
  a.use('/api/zello', zelloRoutes);
  return a;
}
async function call(a, method, url, body) {
  const s = a.listen(0); const base = 'http://127.0.0.1:' + s.address().port;
  try {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  } finally { s.close(); }
}
const owner = (id) => ({ id, slug: id, role: 'owner', user_id: 'u', email: 'o@x' });
const operator = (id) => ({ id, slug: id, role: 'operator', user_id: 'u2', email: 'p@x' });

test('migration: ON for tenants with Zello configured, OFF for the rest and for new tenants', () => {
  assert.equal(tenants.zelloEnabled('t-uses'), true);
  assert.equal(tenants.zelloEnabled('t-none'), false);
  const t = tenants.create({ slug: 'fresh', name: 'Fresh' });
  assert.equal(tenants.zelloEnabled(t.id), false);
});

test('the server refuses Zello config and tokens for an organisation with it off', async () => {
  const a = app(owner('t-none'));
  assert.equal((await call(a, 'GET', '/api/zello/settings')).status, 403);
  assert.equal((await call(a, 'PUT', '/api/zello/settings', { issuer: 'x', private_key: 'y' })).status, 403);
  assert.equal((await call(a, 'POST', '/api/zello/token', {})).status, 403);
  assert.equal((await call(a, 'DELETE', '/api/zello/settings')).status, 403);
  const en = await call(a, 'GET', '/api/zello/enabled');
  assert.deepEqual(en, { status: 200, body: { enabled: false, global_off: false } });
});

test('only an owner can switch it; switching on opens the endpoints again', async () => {
  assert.equal((await call(app(operator('t-none')), 'PUT', '/api/zello/enabled', { enabled: true })).status, 403);
  assert.equal((await call(app(owner('t-none')), 'PUT', '/api/zello/enabled', { enabled: 'yes' })).status, 400);
  const on = await call(app(owner('t-none')), 'PUT', '/api/zello/enabled', { enabled: true });
  assert.deepEqual(on, { status: 200, body: { enabled: true } });
  assert.equal((await call(app(owner('t-none')), 'GET', '/api/zello/settings')).status, 200);
  const off = await call(app(owner('t-none')), 'PUT', '/api/zello/enabled', { enabled: false });
  assert.equal(off.body.enabled, false);
});

test('ZELLO_PANEL=0 is a global kill switch', async () => {
  process.env.ZELLO_PANEL = '0';
  try {
    assert.equal(tenants.zelloEnabled('t-uses'), false);
    assert.equal((await call(app(owner('t-uses')), 'GET', '/api/zello/settings')).status, 403);
    assert.equal((await call(app(owner('t-uses')), 'PUT', '/api/zello/enabled', { enabled: true })).status, 409);
  } finally { delete process.env.ZELLO_PANEL; }
  assert.equal(tenants.zelloEnabled('t-uses'), true);
});
