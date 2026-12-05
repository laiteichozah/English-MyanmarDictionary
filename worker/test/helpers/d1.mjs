// A D1-compatible database on top of Node's built-in SQLite, loaded with the real migrations and (optionally) the real seed,
// so the API is tested against the schema and the data that are deployed. Only the parts of the D1 API the Worker uses.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function createDb({ seed = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const dir = path.join(root, 'migrations');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
  }
  if (seed) sqlite.exec(fs.readFileSync(path.join(root, 'seed.sql'), 'utf8'));
  return d1(sqlite);
}

export function d1(sqlite) {
  return {
    sqlite,
    prepare(sql) {
      const stmt = sqlite.prepare(sql);
      let params = [];
      const api = {
        bind(...p) { params = p; return api; },
        async all() { return { results: stmt.all(...params).map((r) => ({ ...r })), success: true, meta: {} }; },
        async first() { const r = stmt.get(...params); return r ? { ...r } : null; },
        async run() {
          const r = stmt.run(...params);
          return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
        },
      };
      return api;
    },
  };
}
