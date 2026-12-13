const { db } = require('./db');
const crypto = require('crypto');

// ── Schema ──
db.exec(`
  CREATE TABLE IF NOT EXISTS search_operations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('missing_person','security_sweep','event_patrol','welfare_check','custom')),
    status TEXT DEFAULT 'planning' CHECK(status IN ('planning','active','suspended','completed','stood_down')),
    datum_lat REAL,
    datum_lon REAL,
    bounds TEXT,
    subject_info TEXT,
    weather_notes TEXT,
    linked_event_id TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS search_zones (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES search_operations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    geometry TEXT NOT NULL,
    search_method TEXT DEFAULT 'sector' CHECK(search_method IN ('sector','parallel_grid','expanding_square','route_corridor','point_search','river_corridor','river_collection_point')),
    status TEXT DEFAULT 'unassigned' CHECK(status IN ('unassigned','assigned','in_progress','complete','suspended')),
    priority INTEGER DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),
    assigned_team_id TEXT,
    pod REAL DEFAULT 0,
    cumulative_pod REAL DEFAULT 0,
    spacing_m REAL,
    notes TEXT,
    poa REAL DEFAULT 0,
    sweep_count INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS search_teams (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES search_operations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    callsign TEXT,
    token TEXT UNIQUE NOT NULL,
    color TEXT DEFAULT '#00d4ff',
    members TEXT,
    capability TEXT,
    status TEXT DEFAULT 'standby' CHECK(status IN ('standby','deployed','returning','stood_down')),
    last_lat REAL,
    last_lon REAL,
    last_position_at TEXT,
    -- Street-clear checklist: populated when a team is assigned to a zone.
    -- Foot teams get a sorted street list; vehicle teams also get a driving route.
    assigned_zone_id TEXT,
    street_checklist TEXT,         -- JSON array of { name, cleared_at, cleared_by }
    vehicle_route_geometry TEXT,   -- GeoJSON LineString (vehicle teams only)
    vehicle_route_meta TEXT,       -- JSON { distance_m, duration_s }
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS search_reports (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES search_operations(id) ON DELETE CASCADE,
    zone_id TEXT,
    team_id TEXT,
    type TEXT NOT NULL CHECK(type IN ('clue','area_clear','hazard','assist','welfare','photo','checkin','sitrep')),
    lat REAL,
    lon REAL,
    grid_ref TEXT,
    description TEXT,
    photo_url TEXT,
    severity TEXT DEFAULT 'info' CHECK(severity IN ('info','warn','urgent','critical')),
    acknowledged INTEGER DEFAULT 0,
    acknowledged_by TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS search_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL,
    actor TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS search_comms_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_id TEXT NOT NULL,
    from_callsign TEXT,
    to_callsign TEXT,
    message TEXT NOT NULL,
    type TEXT DEFAULT 'radio' CHECK(type IN ('radio','note','system')),
    source_channel TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sz_op ON search_zones(operation_id);
  CREATE INDEX IF NOT EXISTS idx_st_op ON search_teams(operation_id);
  CREATE INDEX IF NOT EXISTS idx_st_token ON search_teams(token);
  CREATE INDEX IF NOT EXISTS idx_sr_op ON search_reports(operation_id);
  CREATE INDEX IF NOT EXISTS idx_sal_op ON search_audit_log(operation_id);
  CREATE INDEX IF NOT EXISTS idx_scl_op ON search_comms_log(operation_id);

  CREATE TABLE IF NOT EXISTS search_datums (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES search_operations(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    kind TEXT DEFAULT 'other' CHECK(kind IN ('lkp','plp','sighting','witness','other')),
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sd_op ON search_datums(operation_id);

  -- Read-only public share links. Tokens scope to one operation and optionally expire.
  -- Used for shared briefing URLs (stakeholders, incoming units) and print view.
  CREATE TABLE IF NOT EXISTS search_share_tokens (
    token TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES search_operations(id) ON DELETE CASCADE,
    created_by TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    revoked INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_sst_op ON search_share_tokens(operation_id);
`);

// ── Residual probability / POD (docs/residual-probability.md) ──
// A sweep is a RECORD, not a checkbox: who searched, with what, in what
// conditions, covering how much. POD is derived from those facts, and
// cumulative_pod on the zone is recomputed from them — never hand-set.
db.exec(`
  CREATE TABLE IF NOT EXISTS search_zone_sweeps (
    id TEXT PRIMARY KEY,
    zone_id TEXT NOT NULL REFERENCES search_zones(id) ON DELETE CASCADE,
    operation_id TEXT NOT NULL,
    team_id TEXT,
    resource_class TEXT NOT NULL,
    method TEXT,
    conditions TEXT,
    coverage REAL DEFAULT 1,
    pod REAL NOT NULL,
    pod_basis TEXT,
    searched_by TEXT,
    notes TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_szs_zone ON search_zone_sweeps(zone_id);
  CREATE INDEX IF NOT EXISTS idx_szs_op ON search_zone_sweeps(operation_id);
`);

for (const col of [
  // Probability the subject is OUTSIDE the search area entirely. Never reduced
  // by searching — you cannot search it — so it RISES as a share while zones
  // clear. That rise is the signal that the area itself may be wrong.
  'poa_outside REAL DEFAULT 0.15',
  'clear_pod_threshold REAL DEFAULT 0.7',
]) {
  try { db.exec(`ALTER TABLE search_operations ADD COLUMN ${col}`); } catch { /* already present */ }
}

for (const col of [
  // Forces the subsurface gate on zones that are not tagged with a water
  // search_method but still drown people — slurry pits, tanks, deep culverts.
  'high_consequence INTEGER DEFAULT 0',
  // A gap left open on purpose has a name against it.
  'risk_accepted_by TEXT',
  'risk_accepted_at TEXT',
  'risk_accepted_reason TEXT',
]) {
  try { db.exec(`ALTER TABLE search_zones ADD COLUMN ${col}`); } catch { /* already present */ }
}

// Additive migrations for pre-checklist DBs — SQLite will error on dup-column
// so we swallow quietly. Runs once per boot, negligible cost.
for (const col of [
  'assigned_zone_id TEXT',
  'street_checklist TEXT',
  'vehicle_route_geometry TEXT',
  'vehicle_route_meta TEXT',
  // Timestamp of most recent deploy → used for fatigue alarm (4h rest
  // threshold). Cleared whenever status leaves 'deployed'/'returning'.
  'deployed_at TEXT',
  // Smart-grid Tier A2: capability guard. platform_type is an enum encoded
  // as TEXT so new platforms can be added without another migration. Legacy
  // rows get NULL and are treated as "unknown — no guard" by the UI.
  'platform_type TEXT',
]) {
  try { db.exec(`ALTER TABLE search_teams ADD COLUMN ${col}`); } catch { /* already present */ }
}

// Smart-grid Tier A1: per-cell terrain classification on zones. terrain_class
// is the dominant class label (land|water|intertidal|mixed). terrain_composition
// is the full JSON fractions object so the UI can surface the mix, not just the
// winner. Pre-existing rows stay NULL and the UI treats them as unclassified.
for (const col of [
  'terrain_class TEXT',
  'terrain_composition TEXT',
  // Tier B1 — river corridor generator: per-zone JSON payload describing
  // either the parent corridor (centreline, chainage, LKP, velocity, head
  // distance, warnings) or a single collection point (weir/dam/bridge with
  // its along-channel chainage). NULL for every non-river zone.
  'corridor_metadata TEXT',
  // Tier B2 — tide-gated intertidal windows: JSON {source, port, windows[]}
  // where each window is [t_low - 2h, t_low + 2h]. NULL when the zone is not
  // intertidal or when tide lookup failed.
  'searchable_windows TEXT',
]) {
  try { db.exec(`ALTER TABLE search_zones ADD COLUMN ${col}`); } catch { /* already present */ }
}

// Tier B1 — the v1 search_zones CHECK constraint only allows
// ('sector','parallel_grid','expanding_square','route_corridor','point_search').
// To add 'river_corridor' + 'river_collection_point' without breaking existing
// rows we rebuild the table into a new one and copy. Idempotent: we detect
// the presence of the new value in the CHECK first and bail if it's already
// there. SQLite doesn't let us ALTER a CHECK in place.
(() => {
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='search_zones'").get();
    const sql = row?.sql || '';
    if (sql.includes("'river_corridor'")) return; // already migrated
    if (!sql.includes('CHECK')) return; // no CHECK constraint (unusual) — nothing to do
    db.exec('BEGIN');
    // Build target table with the widened enum. Mirror every column + default
    // from the live schema precisely; changing names here would orphan data.
    db.exec(`
      CREATE TABLE search_zones__new (
        id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL REFERENCES search_operations(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        geometry TEXT NOT NULL,
        search_method TEXT DEFAULT 'sector' CHECK(search_method IN (
          'sector','parallel_grid','expanding_square','route_corridor','point_search',
          'river_corridor','river_collection_point'
        )),
        status TEXT DEFAULT 'unassigned' CHECK(status IN ('unassigned','assigned','in_progress','complete','suspended')),
        priority INTEGER DEFAULT 3 CHECK(priority BETWEEN 1 AND 5),
        assigned_team_id TEXT,
        pod REAL DEFAULT 0,
        cumulative_pod REAL DEFAULT 0,
        spacing_m REAL,
        notes TEXT,
        poa REAL DEFAULT 0,
        sweep_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        terrain_class TEXT,
        terrain_composition TEXT,
        corridor_metadata TEXT,
        searchable_windows TEXT
      );
    `);
    // Copy every row. Column list is explicit so new/missing cols don't throw.
    db.exec(`
      INSERT INTO search_zones__new (
        id, operation_id, name, geometry, search_method, status, priority,
        assigned_team_id, pod, cumulative_pod, spacing_m, notes, poa,
        sweep_count, created_at, updated_at, completed_at,
        terrain_class, terrain_composition, corridor_metadata, searchable_windows
      )
      SELECT
        id, operation_id, name, geometry, search_method, status, priority,
        assigned_team_id, pod, cumulative_pod, spacing_m, notes, poa,
        sweep_count, created_at, updated_at, completed_at,
        terrain_class, terrain_composition,
        NULL, NULL
      FROM search_zones;
    `);
    db.exec('DROP TABLE search_zones;');
    db.exec('ALTER TABLE search_zones__new RENAME TO search_zones;');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sz_op ON search_zones(operation_id);');
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    // If the rebuild fails we don't want to kill the whole process — log and
    // soldier on. Tier B1 zones will be rejected by the CHECK but everything
    // else keeps working.
    console.warn('[search-db] Tier B1 search_method CHECK migration failed:', err?.message || err);
  }
})();

// Persist the last SITREP recipient list per operation so controllers don't
// retype on every broadcast.
for (const col of [
  'sitrep_recipients TEXT',
  // Hybrid team/member identity. 'team' = single QR, no prompt (legacy behaviour).
  // 'prompt' = default — first load on a phone asks for a name, skip allowed.
  // 'required' = must name in before reporting; no anon use.
  `identity_mode TEXT DEFAULT 'prompt' CHECK(identity_mode IN ('team','prompt','required'))`,
]) {
  try { db.exec(`ALTER TABLE search_operations ADD COLUMN ${col}`); } catch { /* already present */ }
}

// Per-incident talkgroups: state columns on the operation + the retry queue (see lib/talkgroup-incidents.js).
require('./lib/talkgroup-incidents').ensureSchema(db);

// ── Per-team members (sub-token identity) ──
// One team QR is still the entry point; when a field device opens /field/:token
// we mint a sub-token bound to a named member on that device. Reports and
// check-ins can then carry member_id in addition to team_id. Unchanged for
// operations in identity_mode='team'.
db.exec(`
  CREATE TABLE IF NOT EXISTS search_team_members (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES search_teams(id) ON DELETE CASCADE,
    operation_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sub_token TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_stm_team ON search_team_members(team_id);
  CREATE INDEX IF NOT EXISTS idx_stm_sub ON search_team_members(sub_token);
`);

// member_id on reports so clue/checkin/area_clear attribution can be
// individual when the op is in prompt/required mode. NULL when reporting as
// the team (identity_mode='team' or member skipped the prompt).
try { db.exec(`ALTER TABLE search_reports ADD COLUMN member_id TEXT`); } catch { /* already present */ }

// Additive migration: source_channel on comms log (tracks which integration
// a message came from for cross-channel routing and UI badging).
try { db.exec(`ALTER TABLE search_comms_log ADD COLUMN source_channel TEXT`); } catch { /* already present */ }
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_scl_source ON search_comms_log(source_channel)`); } catch { /* ok */ }

// Per-tenant (and optionally per-operation) cross-channel routing table.
// `enabled_channels` is a JSON array of integration names. `fan_out_all` is
// the default: when true, any inbound on one channel fans out to every
// other enabled channel. operation_id=NULL means "tenant default" and
// applies whenever no per-operation override exists.
db.exec(`
  CREATE TABLE IF NOT EXISTS integration_routing (
    tenant_id TEXT NOT NULL,
    operation_id TEXT,
    enabled_channels TEXT NOT NULL DEFAULT '[]',
    fan_out_all INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, operation_id)
  );
  CREATE INDEX IF NOT EXISTS idx_integ_routing_tenant ON integration_routing(tenant_id);

  CREATE TABLE IF NOT EXISTS user_map_preferences (
    user_id TEXT PRIMARY KEY,
    prefs TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
  );
`);

function uuid() { return crypto.randomUUID(); }
function now() { return new Date().toISOString(); }
function generateToken() { return crypto.randomBytes(24).toString('hex'); }

function parseJSON(str) {
  if (!str) return null;
  try { return JSON.parse(str); } catch { return null; }
}

// ── Operations ──
//
// All reads/writes accept an optional `tenantId`. Routes that have an
// authenticated tenant MUST pass it; callers without one (field team tokens
// resolved independently, brief tokens) pass null and the DB layer will trust
// the caller's scoping (field/brief endpoints already look up by operation_id
// and enforce their own auth).
const operations = {
  list(status, tenantId) {
    const base = `
      SELECT o.*,
        (SELECT COUNT(*) FROM search_zones WHERE operation_id = o.id) as zone_count,
        (SELECT COUNT(*) FROM search_teams WHERE operation_id = o.id) as team_count,
        (SELECT COUNT(*) FROM search_reports WHERE operation_id = o.id) as report_count
      FROM search_operations o
    `;
    const where = [];
    const vals = [];
    if (tenantId) { where.push('o.tenant_id = ?'); vals.push(tenantId); }
    if (status) { where.push('o.status = ?'); vals.push(status); }
    const sql = `${base}${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY o.updated_at DESC`;
    const rows = db.prepare(sql).all(...vals);
    return rows.map(r => ({ ...r, subject_info: parseJSON(r.subject_info) }));
  },

  get(id, tenantId) {
    const op = tenantId
      ? db.prepare('SELECT * FROM search_operations WHERE id = ? AND tenant_id = ?').get(id, tenantId)
      : db.prepare('SELECT * FROM search_operations WHERE id = ?').get(id);
    if (!op) return null;
    op.subject_info = parseJSON(op.subject_info);
    op.sitrep_recipients = parseJSON(op.sitrep_recipients) || [];
    op.zones = zones.listByOperation(id);
    op.teams = teams.listByOperation(id);
    op.datums = datums.listByOperation(id);
    return op;
  },

  // Lightweight lookup used by middleware/field-auth to fetch just the
  // tenant_id for a given operation id without hydrating zones/teams/datums.
  getTenantId(id) {
    const row = db.prepare('SELECT tenant_id FROM search_operations WHERE id = ?').get(id);
    return row?.tenant_id || null;
  },

  create({ name, type, datum_lat, datum_lon, bounds, subject_info, weather_notes, linked_event_id, created_by, tenant_id }) {
    const id = uuid();
    const ts = now();
    db.prepare(`
      INSERT INTO search_operations (id, tenant_id, name, type, datum_lat, datum_lon, bounds, subject_info, weather_notes, linked_event_id, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tenant_id || null, name, type, datum_lat || null, datum_lon || null, bounds || null,
      subject_info ? JSON.stringify(subject_info) : null, weather_notes || null,
      linked_event_id || null, created_by || 'operator', ts, ts);
    audit.log(id, created_by || 'operator', 'operation_created', { name, type });
    return this.get(id);
  },

  update(id, fields) {
    const allowed = ['name', 'type', 'status', 'datum_lat', 'datum_lon', 'bounds', 'subject_info', 'weather_notes', 'linked_event_id', 'sitrep_recipients', 'identity_mode'];
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      if (!allowed.includes(k)) continue;
      if (k === 'subject_info' || k === 'sitrep_recipients') {
        sets.push(`${k} = ?`);
        vals.push(JSON.stringify(v));
      } else {
        sets.push(`${k} = ?`);
        vals.push(v);
      }
    }
    if (fields.status === 'completed' || fields.status === 'stood_down') {
      sets.push('closed_at = ?');
      vals.push(now());
    }
    if (!sets.length) return this.get(id);
    sets.push('updated_at = ?');
    vals.push(now());
    vals.push(id);
    db.prepare(`UPDATE search_operations SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    audit.log(id, 'operator', 'operation_updated', fields);
    return this.get(id);
  },

  remove(id) {
    // Cascades defined on child tables (zones/teams/reports/etc) drop their rows.
    const info = db.prepare('DELETE FROM search_operations WHERE id = ?').run(id);
    return info.changes > 0;
  },
};

// ── Zones ──
function hydrateZone(z) {
  if (!z) return z;
  z.geometry = parseJSON(z.geometry);
  // terrain_composition is stored as JSON text for flexibility; callers expect
  // an object. null passes through untouched so the UI can distinguish
  // "unclassified" from "fully land".
  if (Object.prototype.hasOwnProperty.call(z, 'terrain_composition')) {
    z.terrain_composition = parseJSON(z.terrain_composition);
  }
  // Tier B1 corridor metadata + Tier B2 tide windows are JSON blobs. Same
  // treatment as terrain_composition — null → null, parse failure → null.
  if (Object.prototype.hasOwnProperty.call(z, 'corridor_metadata')) {
    z.corridor_metadata = parseJSON(z.corridor_metadata);
  }
  if (Object.prototype.hasOwnProperty.call(z, 'searchable_windows')) {
    z.searchable_windows = parseJSON(z.searchable_windows);
  }
  return z;
}

// The GridGenerator packs corridor metadata into geometry.properties.corridor_metadata
// so the preview layer has everything inline. For persistence we lift it into a
// dedicated column so it's queryable and reads don't have to walk geometry. This
// helper pulls it out and returns the stripped geometry + the metadata.
function extractCorridorMeta(geometry) {
  if (!geometry || typeof geometry !== 'object') return { geometry, corridor_metadata: null };
  const props = geometry.properties || {};
  const meta = props.corridor_metadata || null;
  if (!meta) return { geometry, corridor_metadata: null };
  const newProps = { ...props };
  delete newProps.corridor_metadata;
  return {
    geometry: { ...geometry, properties: newProps },
    corridor_metadata: meta,
  };
}

const zones = {
  listByOperation(operationId) {
    return db.prepare('SELECT * FROM search_zones WHERE operation_id = ? ORDER BY priority ASC, name ASC')
      .all(operationId)
      .map(hydrateZone);
  },

  get(id) {
    const z = db.prepare('SELECT * FROM search_zones WHERE id = ?').get(id);
    if (!z) return null;
    return hydrateZone(z);
  },

  create(operationId, { name, geometry, search_method, priority, spacing_m, poa, notes, terrain_class, terrain_composition, corridor_metadata, searchable_windows }) {
    const id = uuid();
    const ts = now();
    // Lift corridor metadata off geometry.properties if the caller packed it
    // there (GridGenerator preview flow does this). Explicit field wins.
    const lifted = extractCorridorMeta(geometry);
    const meta = corridor_metadata || lifted.corridor_metadata;
    db.prepare(`
      INSERT INTO search_zones (id, operation_id, name, geometry, search_method, priority, spacing_m, poa, notes, terrain_class, terrain_composition, corridor_metadata, searchable_windows, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, operationId, name, JSON.stringify(lifted.geometry), search_method || 'sector',
      priority || 3, spacing_m || null, poa || 0, notes || null,
      terrain_class || null,
      terrain_composition ? (typeof terrain_composition === 'string' ? terrain_composition : JSON.stringify(terrain_composition)) : null,
      meta ? (typeof meta === 'string' ? meta : JSON.stringify(meta)) : null,
      searchable_windows ? (typeof searchable_windows === 'string' ? searchable_windows : JSON.stringify(searchable_windows)) : null,
      ts, ts);
    audit.log(operationId, 'operator', 'zone_created', { zone_id: id, name, search_method });
    // Touch operation
    db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(ts, operationId);
    return this.get(id);
  },

  createBatch(operationId, zoneList) {
    const ts = now();
    const stmt = db.prepare(`
      INSERT INTO search_zones (id, operation_id, name, geometry, search_method, priority, spacing_m, poa, notes, terrain_class, terrain_composition, corridor_metadata, searchable_windows, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const created = [];
    const tx = db.transaction(() => {
      for (const z of zoneList) {
        const id = uuid();
        const lifted = extractCorridorMeta(z.geometry);
        const meta = z.corridor_metadata || lifted.corridor_metadata;
        stmt.run(id, operationId, z.name, JSON.stringify(lifted.geometry), z.search_method || 'sector',
          z.priority || 3, z.spacing_m || null, z.poa || 0, z.notes || null,
          z.terrain_class || null,
          z.terrain_composition ? (typeof z.terrain_composition === 'string' ? z.terrain_composition : JSON.stringify(z.terrain_composition)) : null,
          meta ? (typeof meta === 'string' ? meta : JSON.stringify(meta)) : null,
          z.searchable_windows ? (typeof z.searchable_windows === 'string' ? z.searchable_windows : JSON.stringify(z.searchable_windows)) : null,
          ts, ts);
        created.push(id);
      }
      db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(ts, operationId);
    });
    tx();
    audit.log(operationId, 'operator', 'zones_batch_created', { count: created.length });
    return this.listByOperation(operationId);
  },

  update(id, fields) {
    const z = this.get(id);
    if (!z) return null;
    const allowed = ['name', 'geometry', 'search_method', 'status', 'priority', 'assigned_team_id', 'pod', 'cumulative_pod', 'spacing_m', 'notes', 'poa', 'sweep_count', 'terrain_class', 'terrain_composition', 'corridor_metadata', 'searchable_windows',
      // Residual-probability fields. cumulative_pod and sweep_count stay in this
      // list for migration/backfill only — normal writes go through sweeps.recomputeZone.
      'high_consequence', 'risk_accepted_by', 'risk_accepted_at', 'risk_accepted_reason'];
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      if (!allowed.includes(k)) continue;
      if (k === 'geometry') {
        sets.push(`${k} = ?`);
        vals.push(JSON.stringify(v));
      } else if (k === 'terrain_composition' || k === 'corridor_metadata' || k === 'searchable_windows') {
        sets.push(`${k} = ?`);
        vals.push(v == null ? null : (typeof v === 'string' ? v : JSON.stringify(v)));
      } else {
        sets.push(`${k} = ?`);
        vals.push(v);
      }
    }
    if (fields.status === 'complete' && !z.completed_at) {
      sets.push('completed_at = ?');
      vals.push(now());
    }
    // Auto-deploy team when assigned to a zone
    if (fields.assigned_team_id && fields.assigned_team_id !== z.assigned_team_id) {
      const team = teams.get(fields.assigned_team_id);
      if (team && team.status === 'standby') {
        db.prepare('UPDATE search_teams SET status = ? WHERE id = ?').run('deployed', team.id);
        audit.log(z.operation_id, 'operator', 'team_auto_deployed', { team_id: team.id, zone_id: id });
      }
    }
    // Bayesian cumulative POD update
    if (fields.pod !== undefined && fields.pod > 0) {
      const newCumPOD = 1 - (1 - (z.cumulative_pod || 0)) * (1 - fields.pod);
      sets.push('cumulative_pod = ?');
      vals.push(Math.round(newCumPOD * 1000) / 1000);
      sets.push('sweep_count = ?');
      vals.push((z.sweep_count || 0) + 1);
    }
    if (!sets.length) return z;
    sets.push('updated_at = ?');
    vals.push(now());
    vals.push(id);
    db.prepare(`UPDATE search_zones SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    audit.log(z.operation_id, 'operator', 'zone_updated', { zone_id: id, ...fields });
    db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(now(), z.operation_id);
    return this.get(id);
  },

  delete(id) {
    const z = this.get(id);
    if (!z) return false;
    db.prepare('DELETE FROM search_zones WHERE id = ?').run(id);
    audit.log(z.operation_id, 'operator', 'zone_deleted', { zone_id: id, name: z.name });
    db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(now(), z.operation_id);
    return true;
  },
};

// ── Teams ──
function hydrateTeam(t) {
  if (!t) return t;
  t.members = parseJSON(t.members) || [];
  t.street_checklist = parseJSON(t.street_checklist) || null;
  t.vehicle_route_geometry = parseJSON(t.vehicle_route_geometry) || null;
  t.vehicle_route_meta = parseJSON(t.vehicle_route_meta) || null;
  return t;
}

const teams = {
  listByOperation(operationId) {
    return db.prepare('SELECT * FROM search_teams WHERE operation_id = ? ORDER BY name ASC')
      .all(operationId)
      .map(hydrateTeam);
  },

  get(id) {
    return hydrateTeam(db.prepare('SELECT * FROM search_teams WHERE id = ?').get(id));
  },

  getByToken(token) {
    return hydrateTeam(db.prepare('SELECT * FROM search_teams WHERE token = ?').get(token));
  },

  create(operationId, { name, callsign, color, members, capability, platform_type }) {
    const id = uuid();
    const token = generateToken();
    db.prepare(`
      INSERT INTO search_teams (id, operation_id, name, callsign, token, color, members, capability, platform_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, operationId, name, callsign || name, token, color || '#00d4ff',
      members ? JSON.stringify(members) : '[]', capability || 'foot', platform_type || null, now());
    audit.log(operationId, 'operator', 'team_created', { team_id: id, name, callsign: callsign || name });
    db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(now(), operationId);
    return this.get(id);
  },

  update(id, fields) {
    const t = this.get(id);
    if (!t) return null;
    const allowed = ['name', 'callsign', 'color', 'members', 'capability', 'status', 'platform_type'];
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      if (!allowed.includes(k)) continue;
      if (k === 'members') {
        sets.push(`${k} = ?`);
        vals.push(JSON.stringify(v));
      } else {
        sets.push(`${k} = ?`);
        vals.push(v);
      }
    }
    // Track deployment clock for fatigue alarm. Set when flipping TO deployed
    // (if not already set), clear when leaving deployed/returning. Untouched
    // if status isn't in the update — avoids resetting on unrelated edits.
    if (Object.prototype.hasOwnProperty.call(fields, 'status')) {
      const nextStatus = fields.status;
      const wasActive = t.status === 'deployed' || t.status === 'returning';
      const willBeActive = nextStatus === 'deployed' || nextStatus === 'returning';
      if (willBeActive && !wasActive) {
        sets.push('deployed_at = ?');
        vals.push(now());
      } else if (!willBeActive && wasActive) {
        sets.push('deployed_at = ?');
        vals.push(null);
      }
    }
    if (!sets.length) return t;
    vals.push(id);
    db.prepare(`UPDATE search_teams SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    audit.log(t.operation_id, 'operator', 'team_updated', { team_id: id, ...fields });
    return this.get(id);
  },

  updatePosition(id, lat, lon) {
    db.prepare('UPDATE search_teams SET last_lat = ?, last_lon = ?, last_position_at = ? WHERE id = ?')
      .run(lat, lon, now(), id);
  },

  // Persist the street checklist + (optional) driving route for a team when
  // it gets assigned to a zone. Pass null for streets to clear an assignment.
  setAssignment(id, { zoneId, streets, routeGeometry, routeMeta }) {
    db.prepare(`
      UPDATE search_teams
      SET assigned_zone_id = ?, street_checklist = ?, vehicle_route_geometry = ?, vehicle_route_meta = ?
      WHERE id = ?
    `).run(
      zoneId || null,
      streets ? JSON.stringify(streets) : null,
      routeGeometry ? JSON.stringify(routeGeometry) : null,
      routeMeta ? JSON.stringify(routeMeta) : null,
      id,
    );
    return this.get(id);
  },

  // Mark a single street on the checklist as cleared (or re-open it).
  setStreetCleared(id, streetName, cleared, clearedBy) {
    const t = this.get(id);
    if (!t || !t.street_checklist) return null;
    let found = false;
    const updated = t.street_checklist.map((s) => {
      if (s.name !== streetName) return s;
      found = true;
      return cleared
        ? { ...s, cleared_at: now(), cleared_by: clearedBy || 'field' }
        : { ...s, cleared_at: null, cleared_by: null };
    });
    if (!found) return t;
    db.prepare('UPDATE search_teams SET street_checklist = ? WHERE id = ?')
      .run(JSON.stringify(updated), id);
    return this.get(id);
  },
};

// ── Team members (hybrid identity) ──
const members = {
  listByTeam(teamId) {
    return db.prepare(
      `SELECT id, team_id, operation_id, name, created_at, last_seen_at
       FROM search_team_members WHERE team_id = ? ORDER BY created_at ASC`
    ).all(teamId);
  },
  listByOperation(operationId) {
    return db.prepare(
      `SELECT id, team_id, operation_id, name, created_at, last_seen_at
       FROM search_team_members WHERE operation_id = ? ORDER BY created_at ASC`
    ).all(operationId);
  },
  getBySubToken(subToken) {
    if (!subToken) return null;
    return db.prepare(`SELECT * FROM search_team_members WHERE sub_token = ?`).get(subToken) || null;
  },
  create(teamId, operationId, name) {
    const clean = String(name || '').trim().slice(0, 60);
    if (!clean) throw new Error('Member name required');
    const id = uuid();
    const subToken = generateToken();
    db.prepare(
      `INSERT INTO search_team_members (id, team_id, operation_id, name, sub_token, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(id, teamId, operationId, clean, subToken, now());
    audit.log(operationId, `member:${clean}`, 'member_identified', { team_id: teamId, member_id: id });
    return { id, team_id: teamId, operation_id: operationId, name: clean, sub_token: subToken, created_at: now() };
  },
  touch(memberId) {
    db.prepare(`UPDATE search_team_members SET last_seen_at = ? WHERE id = ?`).run(now(), memberId);
  },
};

// ── Reports ──
const reports = {
  listByOperation(operationId, limit = 100) {
    return db.prepare(`
      SELECT r.*, t.name as team_name, t.callsign as team_callsign,
             m.name as member_name
      FROM search_reports r
      LEFT JOIN search_teams t ON r.team_id = t.id
      LEFT JOIN search_team_members m ON r.member_id = m.id
      WHERE r.operation_id = ?
      ORDER BY r.created_at DESC
      LIMIT ?
    `).all(operationId, limit);
  },

  // created_at can be overridden by the caller when a report is being drained
  // from the field offline queue — we keep the real time-of-action in the audit
  // trail instead of the server-drain time. Clamp to a sane window to reject
  // obvious clock skew / spoofed backdates.
  create(operationId, { zone_id, team_id, member_id, type, lat, lon, grid_ref, description, photo_url, severity, created_at }) {
    const id = uuid();
    const nowTs = now();
    let ts = nowTs;
    if (created_at) {
      const t = new Date(created_at).getTime();
      // Accept up to 7 days backwards (offline stint) and 60s forward (clock drift).
      if (!Number.isNaN(t) && t >= Date.now() - 7 * 86400_000 && t <= Date.now() + 60_000) {
        ts = new Date(t).toISOString();
      }
    }
    db.prepare(`
      INSERT INTO search_reports (id, operation_id, zone_id, team_id, member_id, type, lat, lon, grid_ref, description, photo_url, severity, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, operationId, zone_id || null, team_id || null, member_id || null, type,
      lat || null, lon || null, grid_ref || null, description || null, photo_url || null,
      severity || 'info', ts);
    audit.log(operationId, team_id || 'operator', 'report_submitted', { report_id: id, type, severity, member_id: member_id || null, queued: ts !== nowTs });
    db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(nowTs, operationId);
    return db.prepare('SELECT * FROM search_reports WHERE id = ?').get(id);
  },

  acknowledge(id, by) {
    db.prepare('UPDATE search_reports SET acknowledged = 1, acknowledged_by = ? WHERE id = ?').run(by || 'operator', id);
    const r = db.prepare('SELECT * FROM search_reports WHERE id = ?').get(id);
    if (r) audit.log(r.operation_id, by || 'operator', 'report_acknowledged', { report_id: id });
    return r;
  },
};

// ── Comms ──
const comms = {
  list(operationId, limit = 200) {
    return db.prepare('SELECT * FROM search_comms_log WHERE operation_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(operationId, limit);
  },

  add(operationId, { from_callsign, to_callsign, message, type, source_channel }) {
    db.prepare(`
      INSERT INTO search_comms_log (operation_id, from_callsign, to_callsign, message, type, source_channel, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(operationId, from_callsign || null, to_callsign || null, message, type || 'radio', source_channel || null, now());
    return this.list(operationId, 1)[0];
  },
};

// ── Datums (named reference points: LKP / PLP / sightings / witness locations) ──
const datums = {
  listByOperation(operationId) {
    return db.prepare('SELECT * FROM search_datums WHERE operation_id = ? ORDER BY created_at ASC')
      .all(operationId);
  },

  get(id) {
    return db.prepare('SELECT * FROM search_datums WHERE id = ?').get(id) || null;
  },

  create(operationId, { label, kind, lat, lon, notes }) {
    const id = uuid();
    const ts = now();
    db.prepare(`
      INSERT INTO search_datums (id, operation_id, label, kind, lat, lon, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, operationId, label || 'Datum', kind || 'other', lat, lon, notes || null, ts);
    audit.log(operationId, 'operator', 'datum_created', { id, label, kind, lat, lon });
    db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(ts, operationId);
    return this.get(id);
  },

  update(id, fields) {
    const d = this.get(id);
    if (!d) return null;
    const allowed = ['label', 'kind', 'lat', 'lon', 'notes'];
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      if (!allowed.includes(k)) continue;
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (!sets.length) return d;
    vals.push(id);
    db.prepare(`UPDATE search_datums SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    audit.log(d.operation_id, 'operator', 'datum_updated', { id, ...fields });
    db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(now(), d.operation_id);
    return this.get(id);
  },

  delete(id) {
    const d = this.get(id);
    if (!d) return false;
    db.prepare('DELETE FROM search_datums WHERE id = ?').run(id);
    audit.log(d.operation_id, 'operator', 'datum_deleted', { id, label: d.label });
    db.prepare('UPDATE search_operations SET updated_at = ? WHERE id = ?').run(now(), d.operation_id);
    return true;
  },
};

// ── Audit ──
const pod = require('./pod-model');

// ── Sweeps: the evidence behind any clearance claim ─────────────────────────
const sweeps = {
  listByZone(zoneId) {
    return db.prepare('SELECT * FROM search_zone_sweeps WHERE zone_id = ? ORDER BY created_at ASC')
      .all(zoneId)
      .map(r => ({ ...r, conditions: parseJSON(r.conditions) || [], pod_basis: parseJSON(r.pod_basis) }));
  },

  listByOperation(operationId) {
    return db.prepare('SELECT * FROM search_zone_sweeps WHERE operation_id = ? ORDER BY created_at ASC')
      .all(operationId)
      .map(r => ({ ...r, conditions: parseJSON(r.conditions) || [], pod_basis: parseJSON(r.pod_basis) }));
  },

  /**
   * Record a sweep. POD is DERIVED here from what was actually done — callers
   * do not get to assert it. The correlation penalty is applied against the
   * sweeps already on this zone, so a repeated method is automatically worth
   * less than the first look was.
   */
  create(zoneId, { operation_id, team_id, resource_class, method, conditions,
    coverage, searched_by, notes, started_at, completed_at }) {
    const prior = this.listByZone(zoneId);
    const priorSameMethod = pod.priorSameMethodCount(prior, resource_class, method);
    const { pod: podValue, basis } = pod.computePod({
      resource_class, method,
      conditions: conditions || [],
      coverage: coverage == null ? 1 : coverage,
      priorSameMethod,
    });

    const id = uuid();
    const ts = now();
    db.prepare(`
      INSERT INTO search_zone_sweeps (id, zone_id, operation_id, team_id, resource_class,
        method, conditions, coverage, pod, pod_basis, searched_by, notes,
        started_at, completed_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, zoneId, operation_id, team_id || null, resource_class,
      method || pod.DEFAULT_METHOD[resource_class] || null,
      JSON.stringify(conditions || []),
      coverage == null ? 1 : coverage,
      podValue, JSON.stringify(basis), searched_by || null, notes || null,
      started_at || null, completed_at || ts, ts);

    this.recomputeZone(zoneId);
    audit.log(operation_id, searched_by || 'operator', 'sweep_recorded', {
      zone_id: zoneId, resource_class, method, pod: podValue, coverage,
    });
    return this.get(id);
  },

  get(id) {
    const r = db.prepare('SELECT * FROM search_zone_sweeps WHERE id = ?').get(id);
    if (!r) return null;
    return { ...r, conditions: parseJSON(r.conditions) || [], pod_basis: parseJSON(r.pod_basis) };
  },

  remove(id) {
    const row = this.get(id);
    if (!row) return false;
    db.prepare('DELETE FROM search_zone_sweeps WHERE id = ?').run(id);
    this.recomputeZone(row.zone_id);
    return true;
  },

  /** cumulative_pod and sweep_count on the zone are always derived, never set. */
  recomputeZone(zoneId) {
    const list = this.listByZone(zoneId);
    const cum = pod.cumulativePod(list);
    db.prepare('UPDATE search_zones SET cumulative_pod = ?, sweep_count = ?, updated_at = ? WHERE id = ?')
      .run(cum, list.length, now(), zoneId);
    return cum;
  },
};

const audit = {
  log(operationId, actor, action, detail) {
    db.prepare(`
      INSERT INTO search_audit_log (operation_id, actor, action, detail, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(operationId, actor, action, detail ? JSON.stringify(detail) : null, now());
  },

  list(operationId, limit = 200) {
    return db.prepare('SELECT * FROM search_audit_log WHERE operation_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(operationId, limit)
      .map(r => ({ ...r, detail: parseJSON(r.detail) }));
  },
};

// ── SITREP generator ──
function generateSitrep(operationId) {
  const op = operations.get(operationId);
  if (!op) return null;

  const totalZones = op.zones.length;
  const complete = op.zones.filter(z => z.status === 'complete').length;
  const inProgress = op.zones.filter(z => z.status === 'in_progress').length;
  const unassigned = op.zones.filter(z => z.status === 'unassigned').length;
  const avgPOD = totalZones > 0 ? op.zones.reduce((s, z) => s + (z.cumulative_pod || 0), 0) / totalZones : 0;
  const deployedTeams = op.teams.filter(t => t.status === 'deployed').length;
  const recentReports = reports.listByOperation(operationId, 20);
  const urgentReports = recentReports.filter(r => r.severity === 'urgent' || r.severity === 'critical');
  const clueReports = recentReports.filter(r => r.type === 'clue');

  const lines = [
    `SITREP — ${op.name}`,
    `Generated: ${new Date().toISOString()}`,
    ``,
    `OPERATION: ${op.name} (${op.type.replace(/_/g, ' ')})`,
    `STATUS: ${op.status.toUpperCase()}`,
    op.subject_info ? `SUBJECT: ${op.subject_info.name || 'Unknown'}${op.subject_info.age ? `, age ${op.subject_info.age}` : ''}` : null,
    op.datum_lat ? `DATUM: ${op.datum_lat.toFixed(5)}, ${op.datum_lon.toFixed(5)}` : null,
    ``,
    `COVERAGE:`,
    `  Zones: ${totalZones} total — ${complete} complete, ${inProgress} in progress, ${unassigned} unassigned`,
    `  Average cumulative POD: ${(avgPOD * 100).toFixed(1)}%`,
    `  Teams deployed: ${deployedTeams} of ${op.teams.length}`,
    ``,
    `REPORTS (last 20):`,
    `  Clues: ${clueReports.length}`,
    `  Urgent/Critical: ${urgentReports.length}`,
    `  Total: ${recentReports.length}`,
  ].filter(Boolean);

  if (clueReports.length > 0) {
    lines.push('', 'CLUE DETAIL:');
    for (const c of clueReports) {
      lines.push(`  [${c.created_at}] ${c.team_name || 'Unknown'}: ${c.description || 'No description'}${c.grid_ref ? ` (${c.grid_ref})` : ''}`);
    }
  }

  if (urgentReports.length > 0) {
    lines.push('', 'URGENT REPORTS:');
    for (const r of urgentReports) {
      lines.push(`  [${r.created_at}] ${r.team_name || 'Unknown'} — ${r.type}: ${r.description || 'No description'}`);
    }
  }

  return {
    text: lines.join('\n'),
    operation: op.name,
    status: op.status,
    summary: {
      total_zones: totalZones,
      complete,
      in_progress: inProgress,
      unassigned,
      avg_pod: Math.round(avgPOD * 1000) / 1000,
      deployed_teams: deployedTeams,
      total_teams: op.teams.length,
      clue_count: clueReports.length,
      urgent_count: urgentReports.length,
    },
    generated_at: new Date().toISOString(),
  };
}

// ════════════════════════════════════════════════
// SHARE TOKENS (read-only briefing links)
// ════════════════════════════════════════════════

const shareTokens = {
  create(operationId, { createdBy = null, ttlHours = null } = {}) {
    const token = generateToken();
    const expires = ttlHours ? new Date(Date.now() + ttlHours * 3600 * 1000).toISOString() : null;
    db.prepare(`
      INSERT INTO search_share_tokens (token, operation_id, created_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(token, operationId, createdBy, now(), expires);
    return { token, operation_id: operationId, expires_at: expires };
  },
  getByToken(token) {
    const row = db.prepare(`SELECT * FROM search_share_tokens WHERE token = ? AND revoked = 0`).get(token);
    if (!row) return null;
    if (row.expires_at && new Date(row.expires_at) < new Date()) return null;
    return row;
  },
  listByOperation(operationId) {
    return db.prepare(`SELECT token, created_by, created_at, expires_at, revoked FROM search_share_tokens WHERE operation_id = ? ORDER BY created_at DESC`).all(operationId);
  },
  revoke(token) {
    db.prepare(`UPDATE search_share_tokens SET revoked = 1 WHERE token = ?`).run(token);
  },
};

// Cross-channel routing config per tenant, with optional per-operation override.
const routing = {
  get(tenantId, operationId = null) {
    const row = db.prepare(
      `SELECT enabled_channels, fan_out_all, updated_at FROM integration_routing WHERE tenant_id = ? AND operation_id IS ?`
    ).get(tenantId, operationId);
    if (!row) return null;
    return {
      enabled_channels: parseJSON(row.enabled_channels) || [],
      fan_out_all: row.fan_out_all === 1,
      updated_at: row.updated_at,
    };
  },
  getEffective(tenantId, operationId) {
    // Operation-specific override wins; fall back to tenant default.
    if (operationId) {
      const op = this.get(tenantId, operationId);
      if (op) return op;
    }
    return this.get(tenantId, null) || { enabled_channels: [], fan_out_all: true, updated_at: null };
  },
  set(tenantId, operationId, { enabled_channels, fan_out_all }) {
    const channels = Array.isArray(enabled_channels) ? enabled_channels : [];
    db.prepare(
      `INSERT INTO integration_routing (tenant_id, operation_id, enabled_channels, fan_out_all, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, operation_id) DO UPDATE SET
         enabled_channels = excluded.enabled_channels,
         fan_out_all = excluded.fan_out_all,
         updated_at = excluded.updated_at`
    ).run(tenantId, operationId, JSON.stringify(channels), fan_out_all ? 1 : 0, now());
    return this.get(tenantId, operationId);
  },
  remove(tenantId, operationId) {
    db.prepare(`DELETE FROM integration_routing WHERE tenant_id = ? AND operation_id IS ?`).run(tenantId, operationId);
  },
};

// ════════════════════════════════════════════════
// USER MAP PREFERENCES (per-user, all operations)
// ════════════════════════════════════════════════
// Stored as a single JSON blob per user so we can evolve the shape (basemap,
// show_3d, enabled_layers, camera pitch, label density, etc) without schema
// churn. The server enforces only a loose shape; unknown keys are preserved.

const mapPrefs = {
  get(userId) {
    const row = db.prepare(`SELECT prefs, updated_at FROM user_map_preferences WHERE user_id = ?`).get(userId);
    if (!row) return { prefs: {}, updated_at: null };
    return { prefs: parseJSON(row.prefs) || {}, updated_at: row.updated_at };
  },
  set(userId, prefs) {
    const clean = prefs && typeof prefs === 'object' ? prefs : {};
    const json = JSON.stringify(clean);
    db.prepare(
      `INSERT INTO user_map_preferences (user_id, prefs, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         prefs = excluded.prefs,
         updated_at = excluded.updated_at`
    ).run(userId, json, now());
    return this.get(userId);
  },
};

module.exports = { operations, zones, teams, members, reports, comms, datums, audit, shareTokens, generateSitrep, routing, mapPrefs, sweeps, pod };
