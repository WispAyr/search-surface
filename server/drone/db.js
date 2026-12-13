// Saved drone missions. Own table, own file, same search.db handle.
const crypto = require('crypto');
const { db } = require('../db');

db.exec(`
  CREATE TABLE IF NOT EXISTS drone_missions (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES search_operations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    zone_id TEXT,
    input TEXT NOT NULL,
    params TEXT NOT NULL,
    plan TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'planned',
    created_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_drone_missions_op ON drone_missions(operation_id);
`);

const parse = (r) => r && { ...r, input: JSON.parse(r.input), params: JSON.parse(r.params), plan: JSON.parse(r.plan) };

const missions = {
  list(operationId) {
    return db.prepare('SELECT id, operation_id, name, type, zone_id, status, created_by, created_at, updated_at, plan FROM drone_missions WHERE operation_id = ? ORDER BY created_at DESC')
      .all(operationId).map((r) => { const plan = JSON.parse(r.plan); return { ...r, plan: undefined, stats: plan.stats, warnings: plan.warnings, path: plan.waypoints.map((w) => [w.lon, w.lat]) }; });
  },
  get(id) { return parse(db.prepare('SELECT * FROM drone_missions WHERE id = ?').get(id)); },
  create({ operation_id, name, type, zone_id, input, params, plan, created_by }) {
    const id = 'dm_' + crypto.randomBytes(8).toString('hex');
    const now = new Date().toISOString();
    db.prepare('INSERT INTO drone_missions (id, operation_id, name, type, zone_id, input, params, plan, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, operation_id, name, type, zone_id || null, JSON.stringify(input), JSON.stringify(params), JSON.stringify(plan), created_by || null, now, now);
    return this.get(id);
  },
  setStatus(id, status) { db.prepare('UPDATE drone_missions SET status = ?, updated_at = ? WHERE id = ?').run(status, new Date().toISOString(), id); return this.get(id); },
  remove(id) { return db.prepare('DELETE FROM drone_missions WHERE id = ?').run(id).changes > 0; },
};

module.exports = { missions };
