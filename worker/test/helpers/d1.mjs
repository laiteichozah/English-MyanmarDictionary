// A D1-compatible database on top of Node's built-in SQLite, loaded with the real migrations and, optionally, a small dictionary
// built by the REAL importer from test/fixtures (so the tests run the code that loads the real data). Only the parts of the D1
// API the Worker uses.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildDataset, buildChunks } from '../../scripts/lib/importer.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const fixtureWords = () => JSON.parse(fs.readFileSync(path.join(root, 'test', 'fixtures', 'words.json'), 'utf8'));
export const fixturePhrasebook = () => JSON.parse(fs.readFileSync(path.join(root, 'test', 'fixtures', 'phrasebook.json'), 'utf8'));

// Stand-ins for myanmar-tools and rabbit-node (not needed to test the plumbing): Zawgyi writes the vowel sign E before its consonant.
export const stubZawgyi = {
  isZawgyi: (t) => /[ၠ-႗]/.test(t) || /(^|[\s၊။(),.;:/-])ေ[က-အ]/.test(t),
  toUnicode: (t) => t.replace(/ေ([က-အ])/g, '$1ေ'),
};

export function fixtureDataset() {
  return buildDataset({ words: fixtureWords(), ...fixturePhrasebook(), ...stubZawgyi });
}

export function createDb({ seed = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const dir = path.join(root, 'migrations');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'));
  }
  if (seed) for (const chunk of buildChunks(fixtureDataset())) sqlite.exec(chunk.sql);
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
