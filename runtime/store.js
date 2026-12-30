'use strict';
// Experiment storage: SQLite (node:sqlite) when a file is given, otherwise memory. The schema version is kept in
// PRAGMA user_version and moved forward one migration at a time. Records hold settings and numbers, never text.
const fs = require('node:fs');
const path = require('node:path');
const MAX_EXPERIMENTS = 200;
const MIGRATIONS = [
  'CREATE TABLE experiments (seq INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, label TEXT NOT NULL, body TEXT NOT NULL)',
  'ALTER TABLE experiments ADD COLUMN parent_id TEXT; CREATE INDEX experiments_parent ON experiments (parent_id)',
];
const idOf = seq => 'exp-' + String(seq).padStart(6, '0');
const seqOf = id => /^exp-\d{6,12}$/.test(id) ? Number(id.slice(4)) : -1;

function memoryStore(reason = null) {
  const rows = new Map(); let seq = 0;
  return {kind: 'memory', reason, schemaVersion: null,
    add(rec) { const r = {id: idOf(++seq), ...rec}; rows.set(r.id, structuredClone(r)); while (rows.size > MAX_EXPERIMENTS) rows.delete(rows.keys().next().value); return r; },
    list: () => [...rows.values()].map(r => structuredClone(r)), get: id => rows.has(id) ? structuredClone(rows.get(id)) : null,
    remove: id => rows.delete(id), close() {}};
}
function sqliteStore(file, migrations = MIGRATIONS) {
  const {DatabaseSync} = require('node:sqlite');
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    let version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > migrations.length) throw Object.assign(new Error('newer schema'), {reason: 'newer_schema'});
    for (; version < migrations.length; version++) {
      db.exec('BEGIN IMMEDIATE');
      try { db.exec(migrations[version]); db.exec(`PRAGMA user_version = ${version + 1}`); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
  } catch (e) { db.close(); throw e; }
  try { fs.chmodSync(file, 0o600); } catch { /* not ours to change */ }
  const insert = db.prepare('INSERT INTO experiments (created_at, label, parent_id, body) VALUES (?, ?, ?, ?)');
  const trim = db.prepare('DELETE FROM experiments WHERE seq NOT IN (SELECT seq FROM experiments ORDER BY seq DESC LIMIT ?)');
  const all = db.prepare('SELECT * FROM experiments ORDER BY seq'), one = db.prepare('SELECT * FROM experiments WHERE seq = ?'), del = db.prepare('DELETE FROM experiments WHERE seq = ?');
  const read = r => ({id: idOf(r.seq), label: r.label, createdAt: r.created_at, parentId: r.parent_id, ...JSON.parse(r.body)});
  return {kind: 'sqlite', reason: null, schemaVersion: migrations.length,
    add({label, createdAt, parentId, ...body}) { const {lastInsertRowid} = insert.run(createdAt, label, parentId, JSON.stringify(body)); trim.run(MAX_EXPERIMENTS); return read(one.get(Number(lastInsertRowid))); },
    list: () => all.all().map(read), get: id => { const r = one.get(seqOf(id)); return r ? read(r) : null; },
    remove: id => del.run(seqOf(id)).changes > 0, close: () => db.close()};
}
// A file that cannot be used is left exactly as it is, and the reason is reported.
function openStore(file) {
  if (!file) return memoryStore();
  try { return sqliteStore(file); } catch (e) { return memoryStore(e.reason ?? (e.code === 'ERR_UNKNOWN_BUILTIN_MODULE' ? 'sqlite_missing' : 'unusable_file')); }
}
module.exports = {openStore, memoryStore, sqliteStore, MIGRATIONS};
