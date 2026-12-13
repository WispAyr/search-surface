'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const xp = require('../lib/crosspoint-search-ops');

function fixture() {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE tenants (id TEXT PRIMARY KEY, slug TEXT, name TEXT); CREATE TABLE search_operations (id TEXT, tenant_id TEXT, name TEXT, type TEXT, status TEXT, datum_lat REAL, datum_lon REAL, subject_info TEXT, weather_notes TEXT, created_by TEXT, updated_at TEXT); CREATE TABLE search_zones (id TEXT, operation_id TEXT, name TEXT, geometry TEXT, search_method TEXT, status TEXT, priority INTEGER, assigned_team_id TEXT, pod REAL, notes TEXT); CREATE TABLE search_teams (id TEXT, operation_id TEXT, name TEXT, callsign TEXT, token TEXT, color TEXT, members TEXT, status TEXT, last_lat REAL, last_lon REAL, last_position_at TEXT, assigned_zone_id TEXT, street_checklist TEXT);");
  db.prepare('INSERT INTO tenants VALUES (?,?,?)').run('t1', 'wispayr', 'Wispayr');
  db.prepare('INSERT INTO tenants VALUES (?,?,?)').run('t2', 'raynet-clyde', 'RAYNET');
  const poly = JSON.stringify({ type: 'Feature', properties: { secret: 'x' }, geometry: { type: 'Polygon', coordinates: [[[-4.64, 55.46], [-4.63, 55.46], [-4.63, 55.47], [-4.64, 55.46]]] } });
  db.prepare('INSERT INTO search_operations VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('op1', 't1', 'Missing walker', 'missing_person', 'active', 55.4627, -4.6393, 'Jane Doe, 74, blue coat', 'wet', 'a@b.c', '2026-12-13T22:49:12Z');
  db.prepare('INSERT INTO search_operations VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('op2', 't1', 'Old', 'custom', 'completed', 55, -4, null, null, null, '2026-12-01T00:00:00Z');
  db.prepare('INSERT INTO search_operations VALUES (?,?,?,?,?,?,?,?,?,?,?)').run('op3', 't2', 'Other tenant', 'custom', 'active', 55, -4, null, null, null, '2026-12-13T00:00:00Z');
  db.prepare('INSERT INTO search_zones VALUES (?,?,?,?,?,?,?,?,?,?)').run('z1', 'op1', 'Sector 2', poly, 'parallel_grid', 'in_progress', 1, 't1', 0.35, 'note');
  db.prepare('INSERT INTO search_teams VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run('tm1', 'op1', 'Foot team 1', 'Alpha 1', 'SECRET-TEAM-TOKEN', '#3fb950', 'Bob, Sue', 'deployed', 55.465, -4.6385, '2026-12-13T22:49:50Z', 'z1', '[]');
  return db;
}

test('value matches search.ops@1 (poc-radio docs/search-layer.md) and only carries allowlisted fields', () => {
  const db = fixture();
  const v = xp.buildOpsValue(db, { id: 't1', slug: 'wispayr' }, Date.parse('2026-12-13T22:50:00Z'));
  assert.equal(v.schema, 'search.ops@1'); assert.equal(v.tenant, 'wispayr'); assert.equal(v.at, '2026-12-13T22:50:00.000Z');
  assert.equal(v.operations.length, 1, 'completed ops and other tenants are not sent');
  const op = v.operations[0];
  assert.deepEqual(Object.keys(op).sort(), ['datum', 'id', 'name', 'status', 'teams', 'type', 'updatedAt', 'zones']);
  assert.deepEqual(op.datum, { lat: 55.4627, lon: -4.6393 });
  assert.deepEqual(Object.keys(op.zones[0]).sort(), ['assignedTeamId', 'geometry', 'id', 'method', 'name', 'pod', 'priority', 'status']);
  assert.equal(op.zones[0].geometry.type, 'Polygon');
  assert.deepEqual(op.teams[0], { id: 'tm1', name: 'Foot team 1', callsign: 'Alpha 1', color: '#3fb950', status: 'deployed', assignedZoneId: 'z1', position: { lat: 55.465, lon: -4.6385, at: '2026-12-13T22:49:50.000Z' } });
  const s = JSON.stringify(v);
  for (const bad of ['SECRET-TEAM-TOKEN', 'Jane Doe', 'Bob, Sue', 'note', 'wet', 'a@b.c', '"secret"']) assert.ok(!s.includes(bad), 'leaked ' + bad);
});

test('feed is off unless CROSSPOINT_SEARCH_OPS=1, and exports nothing without the env allowlist AND owner consent', () => {
  const db = fixture();
  assert.equal(xp.configFromEnv({}), null);
  const consent = xp.makeConsent(db);
  const none = xp.configFromEnv({ CROSSPOINT_SEARCH_OPS: '1' });
  assert.deepEqual(none.tenants, []);
  const cfg = xp.configFromEnv({ CROSSPOINT_SEARCH_OPS: '1', CROSSPOINT_SEARCH_TENANTS: 'wispayr,raynet-clyde,Bad.Slug' });
  assert.deepEqual(cfg.tenants, ['wispayr', 'raynet-clyde']);
  assert.deepEqual(xp.exportedTenants(db, cfg, consent), []);
  consent.set('t1', true, 'owner@x');
  assert.deepEqual(xp.exportedTenants(db, cfg, consent).map((t) => t.slug), ['wispayr']);
});

test('publisher declares one channel per consenting tenant and publishes; it never sends anything else', () => {
  const db = fixture();
  const calls = [];
  class FakeDC { constructor(o) { this.opts = o; this.channels = new Map(); } setChannels(l) { calls.push(['declare', l.map((c) => c.name + '|' + c.schema)]); this.channels = new Map(l.map((c) => [c.name, c])); } publish(n, v) { calls.push(['publish', n, v.tenant]); return 1; } heartbeat() {} start() {} stop() {} }
  const cfg = xp.configFromEnv({ CROSSPOINT_SEARCH_OPS: '1', CROSSPOINT_SEARCH_TENANTS: 'wispayr,raynet-clyde' });
  const p = new xp.SearchOpsPublisher(db, cfg, { DataClientImpl: FakeDC, log: () => {} });
  assert.deepEqual(p.tick(), []);
  p.consent.set('t1', true, 'o'); p.consent.set('t2', true, 'o');
  assert.deepEqual(p.tick(), ['wispayr', 'raynet-clyde']);
  assert.deepEqual(calls.filter((c) => c[0] === 'declare').pop()[1], ['search.wispayr.ops|search.ops@1', 'search.raynet-clyde.ops|search.ops@1']);
  assert.deepEqual(calls.filter((c) => c[0] === 'publish').map((c) => c[1] + '=' + c[2]), ['search.wispayr.ops=wispayr', 'search.raynet-clyde.ops=raynet-clyde']);
  assert.equal(p.data.opts.clientId, 'search-surface');
});

test('limits: names cut at 60 and control chars stripped, bad coordinates dropped, polygon point budget', () => {
  const db = fixture();
  db.prepare("UPDATE search_operations SET name = ? WHERE id = 'op1'").run('A'.repeat(70) + '\u0007');
  db.prepare("UPDATE search_teams SET last_lat = 123 WHERE id = 'tm1'").run();
  const big = { type: 'Polygon', coordinates: [Array.from({ length: 1600 }, (_, i) => [-4 - i / 1e4, 55])] };
  db.prepare("INSERT INTO search_zones VALUES ('z2','op1','Huge',?, 'sector','unassigned',2,null,0,null)").run(JSON.stringify(big));
  const op = xp.buildOpsValue(db, { id: 't1', slug: 'wispayr' }).operations[0];
  assert.equal(op.name, 'A'.repeat(60));
  assert.equal(op.teams[0].position, null);
  assert.deepEqual(op.zones.map((z) => z.id), ['z1'], 'zone over the 1500-point budget is left out');
});
