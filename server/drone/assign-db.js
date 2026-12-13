// Drone ↔ search assignments (own table, same search.db).
const crypto = require('crypto');
const { db } = require('../db');

db.exec(`
  CREATE TABLE IF NOT EXISTS drone_assignments (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL REFERENCES search_operations(id) ON DELETE CASCADE,
    slot_slug TEXT NOT NULL,
    slot_name TEXT,
    target_type TEXT NOT NULL DEFAULT 'operation' CHECK(target_type IN ('operation','zone','team','mission')),
    target_id TEXT,
    pilot TEXT,
    notes TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_by TEXT,
    created_at TEXT NOT NULL,
    ended_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_drone_assignments_op ON drone_assignments(operation_id, active);
`);

const assignments = {
  list(opId, { includeEnded = false } = {}) {
    return db.prepare('SELECT * FROM drone_assignments WHERE operation_id = ?' + (includeEnded ? '' : ' AND active = 1') + ' ORDER BY created_at DESC').all(opId);
  },
  get(id) { return db.prepare('SELECT * FROM drone_assignments WHERE id = ?').get(id); },
  create(a) {
    const id = 'da_' + crypto.randomBytes(8).toString('hex');
    db.prepare('INSERT INTO drone_assignments (id, operation_id, slot_slug, slot_name, target_type, target_id, pilot, notes, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, a.operation_id, a.slot_slug, a.slot_name || null, a.target_type || 'operation', a.target_id || null, a.pilot || null, a.notes || null, a.created_by || null, new Date().toISOString());
    return this.get(id);
  },
  end(id) { db.prepare('UPDATE drone_assignments SET active = 0, ended_at = ? WHERE id = ?').run(new Date().toISOString(), id); return this.get(id); },
};
module.exports = { assignments };
