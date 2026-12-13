// Per-incident talkgroups: each search operation gets its own talkgroup on talkgroup.tech, owned by the operator's linked
// talkgroup user. Implements poc-radio docs/embed-incident-talkgroups.md (PR #96).
//
//   operation created            -> POST  /api/v1/embed/talkgroups            {tenant, external_ref:"search:<opId>", name, owner_sub}
//   operation renamed            -> PATCH /api/v1/embed/talkgroups/:ref       {name}
//   closed (completed/stood down) or deleted -> POST /api/v1/embed/talkgroups/:ref/archive   (a talkgroup is NEVER deleted)
//
// Nothing here can block or fail an operation: every call goes through a small persistent queue (table
// talkgroup_incident_jobs) that retries with exponential backoff (30 s doubling to 30 min). The operation row carries the
// state (talkgroup_status: pending | ready | owner_not_linked | cap_reached | error | archived) for the Talkgroup tab.
//
// Off by default: needs env TALKGROUP_INCIDENTS=1 (global), a working embed key (see talkgroup-embed.js) AND the tenant's own
// switch (tenants.talkgroup_incidents, owner toggle in Settings). The host registration on talkgroup must also allow scope
// "talkgroups:manage". Host tokens are minted per request, sent only as a Bearer header and never logged.
'use strict';
const { embedConfig, mintHostToken } = require('./talkgroup-embed');

const REF_PREFIX = 'search:';
const OP_COLUMNS = [
  'talkgroup_id TEXT', 'talkgroup_tenant TEXT', 'talkgroup_owner_sub TEXT', 'talkgroup_name TEXT',
  'talkgroup_status TEXT', 'talkgroup_error TEXT', 'talkgroup_updated_at TEXT',
];
const BASE_DELAY_MS = 30 * 1000;
const MAX_DELAY_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 40;
const OPEN_STATUSES = ['planning', 'active', 'suspended'];
const CLOSED_STATUSES = new Set(['completed', 'stood_down']);

function ensureSchema(db) {
  for (const col of OP_COLUMNS) { try { db.exec('ALTER TABLE search_operations ADD COLUMN ' + col); } catch { /* present, or table not created yet */ } }
  db.exec(`
    CREATE TABLE IF NOT EXISTS talkgroup_incident_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      op_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('create','rename','archive')),
      payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      last_code TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tgij_op ON talkgroup_incident_jobs(op_id, id);
  `);
}

const refOf = (opId) => REF_PREFIX + opId;
const cleanName = (n) => String(n || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48) || 'Incident';
const nowIso = () => new Date().toISOString();

function makeIncidents(db, { env = process.env, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), tgTenantFor = null, log = console } = {}) {
  ensureSchema(db);
  let running = false;
  let timer = null;

  const baseUrl = () => String(env.TALKGROUP_API_URL || 'https://ptt.talkgroup.tech').replace(/\/+$/, '');
  const serviceSub = () => env.TALKGROUP_INCIDENTS_SERVICE_SUB || 'search-service';
  const globalOn = () => /^(1|true|on|yes)$/i.test(String(env.TALKGROUP_INCIDENTS || '')) && embedConfig(env).enabled;
  const tenantOn = (tenantId) => {
    if (!tenantId) return false;
    try { return db.prepare('SELECT talkgroup_incidents AS v FROM tenants WHERE id = ?').get(tenantId)?.v === 1; } catch { return false; }
  };
  const enabledFor = (tenantId) => globalOn() && tenantOn(tenantId);

  const getOp = (id) => db.prepare('SELECT * FROM search_operations WHERE id = ?').get(id) || null;
  function setState(opId, fields) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    db.prepare('UPDATE search_operations SET ' + keys.map((k) => k + ' = ?').join(', ') + ', talkgroup_updated_at = ? WHERE id = ?')
      .run(...keys.map((k) => fields[k]), nowIso(), opId);
  }

  /** The operator who owns the incident: the creating user. Returns { id, email } or null. */
  function resolveOwner(op) {
    if (op.talkgroup_owner_sub) return { id: op.talkgroup_owner_sub };
    const email = String(op.created_by || '');
    if (!email.includes('@')) return null;
    const u = db.prepare('SELECT id, email FROM tenant_users WHERE tenant_id = ? AND lower(email) = lower(?)').get(op.tenant_id, email);
    return u ? { id: u.id, email: u.email } : null;
  }
  function talkgroupTenant(op, ownerId, ownerEmail) {
    if (tgTenantFor) { const t = tgTenantFor({ tenant_id: op.tenant_id, user_id: ownerId, email: ownerEmail || null }); if (t) return t; }
    return db.prepare('SELECT slug FROM tenants WHERE id = ?').get(op.tenant_id)?.slug || null;
  }

  function enqueue(opId, action, payload, { replaceQueued = false } = {}) {
    if (replaceQueued) db.prepare('DELETE FROM talkgroup_incident_jobs WHERE op_id = ? AND action = ? AND attempts = 0').run(opId, action);
    db.prepare('INSERT INTO talkgroup_incident_jobs (op_id, action, payload, attempts, next_at, created_at) VALUES (?, ?, ?, 0, ?, ?)')
      .run(opId, action, JSON.stringify(payload), now(), now());
  }

  /** Plan a create for an operation (used by onCreated and the backfill). Returns a description; queues nothing unless apply. */
  function planCreate(op) {
    const owner = resolveOwner(op);
    const tenant = owner ? talkgroupTenant(op, owner.id, owner.email) : null;
    return { op_id: op.id, tenant_id: op.tenant_id, name: cleanName(op.name), owner_sub: owner?.id || null, owner_email: owner?.email || null, talkgroup_tenant: tenant, external_ref: refOf(op.id) };
  }
  function queueCreate(op, plan) {
    if (!plan.owner_sub || !plan.talkgroup_tenant) {
      setState(op.id, { talkgroup_status: 'owner_not_linked', talkgroup_error: 'owner_unknown' });
      return false;
    }
    setState(op.id, { talkgroup_status: 'pending', talkgroup_error: null, talkgroup_owner_sub: plan.owner_sub, talkgroup_tenant: plan.talkgroup_tenant });
    enqueue(op.id, 'create', { tenant: plan.talkgroup_tenant, external_ref: plan.external_ref, name: plan.name, owner_sub: plan.owner_sub });
    return true;
  }

  // ── hooks called from the operation routes: never throw, never block ──
  function safe(fn) { try { fn(); kick(); } catch (e) { log.warn && log.warn('[talkgroup-incidents] hook failed: ' + (e && e.message)); } }

  function onCreated(op, ctx = {}) {
    safe(() => {
      if (!op || !enabledFor(op.tenant_id) || op.talkgroup_status) return;
      const full = { ...getOp(op.id) };
      if (ctx.user_id) full.talkgroup_owner_sub = String(ctx.user_id);
      const plan = planCreate(full);
      if (ctx.email && !plan.owner_email) plan.owner_email = ctx.email;
      queueCreate(full, plan);
    });
  }
  function onRenamed(op) {
    safe(() => {
      const cur = op && getOp(op.id);
      if (!cur || !cur.talkgroup_status || cur.talkgroup_status === 'archived') return;
      enqueue(cur.id, 'rename', { tenant: cur.talkgroup_tenant, external_ref: refOf(cur.id), name: cleanName(cur.name) }, { replaceQueued: true });
    });
  }
  function onClosed(op) {
    safe(() => {
      const cur = op && getOp(op.id);
      if (!cur || !cur.talkgroup_status || cur.talkgroup_status === 'archived') return;
      if (db.prepare("SELECT 1 FROM talkgroup_incident_jobs WHERE op_id = ? AND action = 'archive'").get(cur.id)) return;
      enqueue(cur.id, 'archive', { tenant: cur.talkgroup_tenant, external_ref: refOf(cur.id) });
    });
  }
  /** Call BEFORE deleting the operation row: the archive job is self-contained, so it survives the delete. */
  function onDeleting(op) {
    safe(() => {
      const cur = op && getOp(op.id);
      if (!cur || !cur.talkgroup_status || cur.talkgroup_status === 'archived') return;
      enqueue(cur.id, 'archive', { tenant: cur.talkgroup_tenant, external_ref: refOf(cur.id) });
    });
  }

  // ── HTTP to talkgroup ──
  async function call(method, path, tenant, body) {
    try {
      const token = mintHostToken({ tenant, sub: serviceSub(), env, now: now() });
      const res = await fetchImpl(baseUrl() + path, {
        method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8000),
      });
      let json = {};
      try { json = await res.json(); } catch { /* empty body */ }
      return { status: res.status, body: json && typeof json === 'object' ? json : {} };
    } catch (e) {
      return { status: 0, body: { code: e && e.status === 503 ? 'not_configured' : 'network' } };
    }
  }

  const codeOf = (r) => String(r.body.code || (r.status ? 'http_' + r.status : 'network')).slice(0, 48);
  const dropJob = (id) => db.prepare('DELETE FROM talkgroup_incident_jobs WHERE id = ?').run(id);
  function backoff(job, code) {
    const attempts = job.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) { dropJob(job.id); return 'gave_up'; }
    const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** job.attempts);
    db.prepare('UPDATE talkgroup_incident_jobs SET attempts = ?, next_at = ?, last_code = ? WHERE id = ?').run(attempts, now() + delay, code, job.id);
    return 'retry';
  }

  /** Run one job. Returns 'done' | 'retry' | 'dropped'. */
  async function execute(job) {
    const p = JSON.parse(job.payload);
    const op = getOp(job.op_id);
    const ref = encodeURIComponent(p.external_ref);
    let r;
    if (job.action === 'create') {
      const name = op ? cleanName(op.name) : p.name; // the name as it is NOW
      r = await call('POST', '/api/v1/embed/talkgroups', p.tenant, { tenant: p.tenant, external_ref: p.external_ref, name, owner_sub: p.owner_sub });
      if (r.status === 200 || r.status === 201) {
        setState(job.op_id, { talkgroup_id: r.body.talkgroup_id, talkgroup_name: r.body.name || name, talkgroup_status: r.body.archived ? 'archived' : 'ready', talkgroup_error: null });
        dropJob(job.id); return 'done';
      }
      const code = codeOf(r);
      if (r.status === 409 && code === 'talkgroup_archived') {
        setState(job.op_id, { talkgroup_id: r.body.talkgroup_id || null, talkgroup_status: 'archived', talkgroup_error: null });
        db.prepare("DELETE FROM talkgroup_incident_jobs WHERE op_id = ? AND action IN ('create','rename')").run(job.op_id);
        return 'done';
      }
      if (r.status === 400) { setState(job.op_id, { talkgroup_status: 'error', talkgroup_error: code }); dropJob(job.id); return 'dropped'; }
      const status = (code === 'user_not_linked' || code === 'user_disabled') ? 'owner_not_linked' : code === 'incident_cap_reached' ? 'cap_reached' : (r.status === 0 || r.status === 429 || r.status >= 500) ? 'pending' : 'error';
      setState(job.op_id, { talkgroup_status: status, talkgroup_error: code });
      return backoff(job, code) === 'gave_up' ? (setState(job.op_id, { talkgroup_status: status === 'pending' ? 'error' : status, talkgroup_error: 'gave_up:' + code }), 'dropped') : 'retry';
    }
    if (job.action === 'rename') {
      const name = op ? cleanName(op.name) : p.name;
      r = await call('PATCH', '/api/v1/embed/talkgroups/' + ref, p.tenant, { tenant: p.tenant, name });
      if (r.status === 200) { setState(job.op_id, { talkgroup_name: r.body.name || name }); dropJob(job.id); return 'done'; }
      const code = codeOf(r);
      if (r.status === 409 && code === 'talkgroup_archived') { setState(job.op_id, { talkgroup_status: 'archived' }); dropJob(job.id); return 'done'; }
      if (r.status === 404 || r.status === 400) { setState(job.op_id, { talkgroup_error: code }); dropJob(job.id); return 'dropped'; }
      backoff(job, code); return 'retry';
    }
    // archive
    r = await call('POST', '/api/v1/embed/talkgroups/' + ref + '/archive', p.tenant, { tenant: p.tenant });
    if (r.status === 200) { setState(job.op_id, { talkgroup_status: 'archived', talkgroup_error: null }); dropJob(job.id); return 'done'; }
    const code = codeOf(r);
    // poc-radio: an archive that races the very first create can get a 404, so a 404 is retried a few times before giving up.
    if (r.status === 404 && job.attempts < 5) { backoff(job, code); return 'retry'; }
    if (r.status === 404 || r.status === 400) { setState(job.op_id, { talkgroup_error: code }); dropJob(job.id); return 'dropped'; }
    backoff(job, code); return 'retry';
  }

  /** Process due jobs, oldest first, at most limit per call (the host limit is 60 requests/min). Jobs of one operation run in order. */
  let chain = Promise.resolve();
  // Serialised: a manual/hook-triggered run and the timer never overlap (each waits for the one before it).
  function runDue(opts = {}) { chain = chain.then(() => runDueNow(opts)).catch(() => ({ ran: 0 })); return chain; }
  async function runDueNow({ limit = 10 } = {}) {
    if (!globalOn()) return { ran: 0 };
    running = true;
    let ran = 0;
    try {
      const due = db.prepare('SELECT * FROM talkgroup_incident_jobs WHERE next_at <= ? ORDER BY id').all(now());
      for (const job of due) {
        if (ran >= limit) break;
        if (db.prepare('SELECT 1 FROM talkgroup_incident_jobs WHERE op_id = ? AND id < ?').get(job.op_id, job.id)) continue; // earlier job of this op still pending
        ran++;
        try { await execute(job); } catch (e) { backoff(job, 'internal'); log.warn && log.warn('[talkgroup-incidents] job failed: ' + (e && e.message)); }
      }
    } finally { running = false; }
    return { ran };
  }
  function kick() { if (globalOn()) setImmediate(() => { runDue().catch(() => {}); }); }
  function start({ intervalMs = 15000 } = {}) {
    if (timer || !globalOn()) return false;
    timer = setInterval(() => { runDue().catch(() => {}); }, intervalMs);
    if (timer.unref) timer.unref();
    return true;
  }
  const stop = () => { if (timer) { clearInterval(timer); timer = null; } };

  /** State for the Talkgroup tab. */
  function describe(op) {
    const jobs = db.prepare('SELECT action, attempts, next_at, last_code FROM talkgroup_incident_jobs WHERE op_id = ? ORDER BY id').all(op.id);
    return {
      enabled: enabledFor(op.tenant_id),
      global_on: globalOn(),
      tenant_on: tenantOn(op.tenant_id),
      status: op.talkgroup_status || 'none',
      talkgroup_id: op.talkgroup_id || null,
      name: op.talkgroup_name || null,
      error: op.talkgroup_error || null,
      queued: jobs.length,
      next_retry_at: jobs.length ? new Date(Math.min(...jobs.map((j) => j.next_at))).toISOString() : null,
    };
  }
  /** For the panel token: the op's incident talkgroup, only while it is live. */
  function panelClaim(op) {
    if (!op || !enabledFor(op.tenant_id) || op.talkgroup_status !== 'ready' || !op.talkgroup_id || !op.talkgroup_tenant) return null;
    return { talkgroup_id: op.talkgroup_id, tenant: op.talkgroup_tenant };
  }
  /** Manual retry (Talkgroup tab): makes queued jobs due now, or queues a create when there is no talkgroup yet. */
  function retry(op, user) {
    if (!enabledFor(op.tenant_id)) return { ok: false, reason: 'incidents_off' };
    if (op.talkgroup_status === 'archived') return { ok: false, reason: 'archived' };
    const n = db.prepare('UPDATE talkgroup_incident_jobs SET next_at = ?, attempts = 0 WHERE op_id = ?').run(now(), op.id).changes;
    if (!n && !op.talkgroup_id) {
      const full = { ...op };
      if (!full.talkgroup_owner_sub && user?.user_id) full.talkgroup_owner_sub = String(user.user_id);
      if (!queueCreate(full, planCreate(full))) return { ok: false, reason: 'owner_unknown' };
    } else if (!n && op.talkgroup_status === 'error') {
      enqueue(op.id, 'rename', { tenant: op.talkgroup_tenant, external_ref: refOf(op.id), name: cleanName(op.name) });
    }
    kick();
    return { ok: true };
  }

  /** Active operations that have no incident talkgroup yet. Pure read: no writes, no calls. */
  function plan({ tenantSlug = null } = {}) {
    const rows = db.prepare('SELECT o.*, t.slug AS tenant_slug FROM search_operations o LEFT JOIN tenants t ON t.id = o.tenant_id WHERE o.status IN (' + OPEN_STATUSES.map(() => '?').join(',') + ') AND o.talkgroup_id IS NULL AND o.talkgroup_status IS NULL' + (tenantSlug ? ' AND t.slug = ?' : '') + ' ORDER BY o.created_at', ).all(...OPEN_STATUSES, ...(tenantSlug ? [tenantSlug] : []));
    return rows.map((o) => ({ ...planCreate(o), tenant_slug: o.tenant_slug, status: o.status, tenant_enabled: enabledFor(o.tenant_id) }));
  }
  /** Queue creates for plan() items whose tenant is enabled and whose owner resolves. */
  function backfill(opts = {}) {
    const queued = []; const skipped = [];
    for (const item of plan(opts)) {
      if (!item.tenant_enabled) { skipped.push({ op_id: item.op_id, reason: 'tenant_off' }); continue; }
      const op = getOp(item.op_id);
      if (queueCreate(op, item)) queued.push(item.op_id); else skipped.push({ op_id: item.op_id, reason: 'owner_unknown' });
    }
    return { queued, skipped };
  }

  return { enabledFor, globalOn, tenantOn, onCreated, onRenamed, onClosed, onDeleting, runDue, start, stop, kick, describe, panelClaim, retry, plan, backfill, _call: call };
}

module.exports = { makeIncidents, ensureSchema, REF_PREFIX, CLOSED_STATUSES, OPEN_STATUSES };
