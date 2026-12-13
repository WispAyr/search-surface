// search.<tenant>.ops publisher → Crosspoint (schema search.ops@1). OFF unless CROSSPOINT_SEARCH_OPS=1.
//
// Ewan approved an account-scoped feed carrying each tenant's search picture to talkgroup's search layer (13 Dec 2026).
// Shape: matches WispAyr/poc-radio docs/search-layer.md (PR #94) exactly, including its limits.
//
// Opt-in TWICE per tenant, both off by default:
//   1. env allowlist  CROSSPOINT_SEARCH_TENANTS=<slug>[,<slug>…]   (ops decision; default none)
//   2. the tenant's owner switches it on (PUT /api/crosspoint/search-ops, stored in crosspoint_export_consent)
// Data is an ALLOWLIST built from scratch per publish. Never sent: team tokens, members, street checklists, subject_info
// (who is missing), weather notes, reports, comms, audit, photos, share tokens, created_by. Only planning/active/suspended ops.
// Publish-only: no commands are accepted, nothing comes back, and the hub is never restarted by this.
'use strict';
const path = require('path');
const { pathToFileURL } = require('url');

const SCHEMA = 'search.ops@1';
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,31}$/;
const LIMITS = { operations: 20, zones: 100, teams: 60, points: 1500, name: 60 };
const OP_TYPES = new Set(['missing_person', 'security_sweep', 'event_patrol', 'welfare_check', 'custom']);
const OP_STATUS = ['planning', 'active', 'suspended'];
const ZONE_STATUS = new Set(['unassigned', 'assigned', 'in_progress', 'complete', 'suspended']);
const TEAM_STATUS = new Set(['standby', 'deployed', 'returning', 'stood_down']);

const channelName = (slug) => 'search.' + slug + '.ops';
const cleanName = (s) => (s == null ? null : String(s).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, LIMITS.name));
const iso = (s) => { const d = new Date(s); return Number.isFinite(d.getTime()) ? d.toISOString() : null; };
const lat = (v) => (typeof v === 'number' && v >= -90 && v <= 90 ? v : null);
const lon = (v) => (typeof v === 'number' && v >= -180 && v <= 180 ? v : null);

function initSchema(db) {
  db.exec("CREATE TABLE IF NOT EXISTS crosspoint_export_consent (tenant_id TEXT NOT NULL, feed TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, consented_by TEXT, consented_at TEXT, PRIMARY KEY (tenant_id, feed))");
}

/** Polygon / MultiPolygon only, coordinates [lon, lat] in range; spends from a shared point budget. */
function cleanGeometry(raw, budget) {
  let g = raw;
  try { if (typeof g === 'string') g = JSON.parse(g); } catch { return null; }
  if (g && g.type === 'Feature') g = g.geometry;
  if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) return null;
  const ring = (r) => { if (!Array.isArray(r)) return null; const out = []; for (const p of r) { if (!Array.isArray(p)) continue; const x = lon(p[0]), y = lat(p[1]); if (x != null && y != null) out.push([x, y]); } return out.length >= 4 ? out : null; };
  const poly = (rs) => (Array.isArray(rs) ? rs.map(ring).filter(Boolean) : []);
  const coordinates = g.type === 'Polygon' ? poly(g.coordinates) : (Array.isArray(g.coordinates) ? g.coordinates.map(poly).filter((p) => p.length) : []);
  const count = (a) => (Array.isArray(a) && typeof a[0] === 'number' ? 1 : Array.isArray(a) ? a.reduce((n, x) => n + count(x), 0) : 0);
  const n = count(coordinates);
  if (!coordinates.length || n > budget.left) return null;
  budget.left -= n;
  return { type: g.type, coordinates };
}

/** The whole current picture for one tenant (pure; reads only). */
function buildOpsValue(db, tenant, now = Date.now()) {
  const ops = db.prepare(
    "SELECT id, name, type, status, datum_lat, datum_lon, updated_at FROM search_operations WHERE tenant_id = ? AND status IN ('planning','active','suspended') ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'planning' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?"
  ).all(String(tenant.id), LIMITS.operations);
  const zq = db.prepare('SELECT id, name, status, priority, search_method, assigned_team_id, pod, geometry FROM search_zones WHERE operation_id = ? ORDER BY priority, name LIMIT ?');
  const tq = db.prepare('SELECT id, name, callsign, color, status, assigned_zone_id, last_lat, last_lon, last_position_at FROM search_teams WHERE operation_id = ? ORDER BY name LIMIT ?');
  const budget = { left: LIMITS.points };
  return {
    schema: SCHEMA,
    tenant: tenant.slug,
    at: new Date(now).toISOString(),
    operations: ops.map((o) => {
      const dl = lat(o.datum_lat), dn = lon(o.datum_lon);
      return {
        id: String(o.id), name: cleanName(o.name), type: OP_TYPES.has(o.type) ? o.type : 'custom', status: o.status,
        datum: dl != null && dn != null ? { lat: dl, lon: dn } : null,
        updatedAt: iso(o.updated_at),
        zones: zq.all(o.id, LIMITS.zones).map((z) => ({
          id: String(z.id), name: cleanName(z.name), status: ZONE_STATUS.has(z.status) ? z.status : 'unassigned',
          priority: Number.isInteger(z.priority) ? z.priority : null, method: z.search_method || null,
          assignedTeamId: z.assigned_team_id || null, pod: typeof z.pod === 'number' ? z.pod : null,
          geometry: cleanGeometry(z.geometry, budget),
        })).filter((z) => z.geometry),
        teams: tq.all(o.id, LIMITS.teams).map((t) => {
          const y = lat(t.last_lat), x = lon(t.last_lon);
          return {
            id: String(t.id), name: cleanName(t.name), callsign: cleanName(t.callsign), color: /^#[0-9a-fA-F]{3,8}$/.test(t.color || '') ? t.color : null,
            status: TEAM_STATUS.has(t.status) ? t.status : 'standby', assignedZoneId: t.assigned_zone_id || null,
            position: y != null && x != null ? { lat: y, lon: x, at: iso(t.last_position_at) } : null,
          };
        }),
      };
    }),
  };
}

function configFromEnv(env = process.env) {
  if (env.CROSSPOINT_SEARCH_OPS !== '1') return null;
  const tenants = String(env.CROSSPOINT_SEARCH_TENANTS || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => SLUG_RE.test(s));
  return {
    url: env.CROSSPOINT_URL || 'ws://127.0.0.1:47870/ws',
    clientId: env.CROSSPOINT_SEARCH_CLIENT_ID || 'search-surface',
    tokenFile: env.CROSSPOINT_SEARCH_TOKEN_FILE || null,
    tenants,
    pollMs: Math.max(5000, parseInt(env.CROSSPOINT_SEARCH_POLL_MS || '', 10) || 15000),
    heartbeatMs: 30000,
  };
}

function makeConsent(db) {
  initSchema(db);
  const get = db.prepare("SELECT enabled, consented_by, consented_at FROM crosspoint_export_consent WHERE tenant_id = ? AND feed = 'search.ops'");
  const set = db.prepare("INSERT INTO crosspoint_export_consent (tenant_id, feed, enabled, consented_by, consented_at) VALUES (?, 'search.ops', ?, ?, ?) ON CONFLICT(tenant_id, feed) DO UPDATE SET enabled = excluded.enabled, consented_by = excluded.consented_by, consented_at = excluded.consented_at");
  return {
    get: (tenantId) => { const r = get.get(String(tenantId)); return { enabled: !!(r && r.enabled), consented_by: r?.consented_by || null, consented_at: r?.consented_at || null }; },
    set: (tenantId, enabled, by) => set.run(String(tenantId), enabled ? 1 : 0, by || null, new Date().toISOString()),
  };
}

/** Which tenants actually export right now: env allowlist ∩ owner consent ∩ exists. */
function exportedTenants(db, cfg, consent) {
  const out = [];
  for (const slug of cfg.tenants) {
    const t = db.prepare('SELECT id, slug FROM tenants WHERE slug = ?').get(slug);
    if (t && consent.get(t.id).enabled) out.push(t);
  }
  return out;
}

class SearchOpsPublisher {
  constructor(db, cfg, { DataClientImpl, WebSocketImpl = globalThis.WebSocket, log = (s) => console.log('[crosspoint search.ops] ' + s) } = {}) {
    this.db = db; this.cfg = cfg; this.log = log; this.consent = makeConsent(db);
    this.data = new DataClientImpl({ url: cfg.url, clientId: cfg.clientId, name: 'search-surface', kind: 'search', version: '1',
      tokenFile: cfg.tokenFile, WebSocketImpl, dedupe: true, log });
    this.declaredFor = '';
    this.timer = null;
  }
  tick(now = Date.now()) {
    const tenants = exportedTenants(this.db, this.cfg, this.consent);
    const key = tenants.map((t) => t.slug).join(',');
    if (key !== this.declaredFor) {
      this.data.setChannels(tenants.map((t) => ({ name: channelName(t.slug), schema: SCHEMA, label: t.slug + ' search ops (search-surface)', heartbeatMs: this.cfg.heartbeatMs })));
      this.declaredFor = key;
    }
    for (const t of tenants) this.data.publish(channelName(t.slug), buildOpsValue(this.db, t, now), now);
    return tenants.map((t) => t.slug);
  }
  start() {
    this.data.start();
    const run = () => { try { this.tick(); } catch (e) { this.log('tick failed: ' + e.message); } };
    run();
    this.timer = setInterval(run, this.cfg.pollMs); this.timer.unref?.();
    this.hb = setInterval(() => { for (const name of this.data.channels.keys()) this.data.heartbeat(name); }, this.cfg.heartbeatMs); this.hb.unref?.();
  }
  stop() { clearInterval(this.timer); clearInterval(this.hb); this.data.stop(); }
}

/** Called from index.js. Does nothing unless CROSSPOINT_SEARCH_OPS=1. Never throws into the API. */
async function startFromEnv(db, env = process.env) {
  const cfg = configFromEnv(env);
  if (!cfg) return null;
  if (typeof globalThis.WebSocket !== 'function') { console.log('[crosspoint search.ops] no WebSocket in this Node; off'); return null; }
  try {
    const { DataClient } = await import(pathToFileURL(path.join(__dirname, '..', 'vendor', 'crosspoint-lib', 'data.mjs')).href);
    // Publish-only client: its token is scoped publish:search.*.ops, so skip the empty register frame (same as poc-radio's EdgeDataClient).
    class PublishOnlyClient extends DataClient { register() { this.registered = true; return true; } }
    const p = new SearchOpsPublisher(db, cfg, { DataClientImpl: PublishOnlyClient });
    p.start();
    console.log('[crosspoint search.ops] on: allowlist=' + (cfg.tenants.join(',') || '(none)') + ' client=' + cfg.clientId);
    return p;
  } catch (e) { console.log('[crosspoint search.ops] failed to start: ' + e.message); return null; }
}

module.exports = { SCHEMA, LIMITS, channelName, buildOpsValue, configFromEnv, makeConsent, exportedTenants, SearchOpsPublisher, startFromEnv, initSchema };
