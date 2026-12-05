// Reads the source dictionary database (an SQLite file) and writes the SQL chunks that fill the tables of migrations/0003.
//
//   node scripts/import-source.mjs [--source migrations/myandict.sqlite] [--out data/build] [--allow-missing-zawgyi-tools]
//
// The source file is only ever opened read-only. Its "myandict_detail" table is encrypted by the application it came from and is
// not read. About 470 texts are in the old Zawgyi encoding; converting them needs rabbit-node (a devDependency). Without it the
// importer stops, unless you accept leaving those texts out with --allow-missing-zawgyi-tools.
//
// Output (data/build/, ignored by git): NNN-table-NNN.sql chunks and manifest.json. Load them with scripts/load-chunks.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { buildDataset, buildChunks } from './lib/importer.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : fallback; };
const flag = (name) => process.argv.includes(name);
const source = path.resolve(root, arg('--source', 'migrations/myandict.sqlite'));
const outDir = path.resolve(root, arg('--out', 'data/build'));

const MYANMAR = /[က-႟]/;

// A text is Zawgyi only if it has a sign that cannot occur in Unicode Myanmar: a letter from the Zawgyi-only range (U+1060–U+1097,
// U+1033/U+1034), or the vowel sign E written BEFORE its consonant at the start of a word. This is deliberately conservative:
// rabbit-node turns Unicode text into garbage ("စိတ်" becomes "စိတျ"), so it must only ever be given text that is certainly
// Zawgyi. A text without these signs is identical in both encodings, so nothing is lost by leaving it alone.
// (Google's myanmar-tools would be the detector of choice, but its npm package 1.2.0 is published without its build and cannot load.)
export const zawgyiSigns = (t) => /[ဳဴၠ-႗]/.test(t) || /(^|[s၊။(),.;:/-])ေ[က-အ]/.test(t);

function zawgyiTools() {
  try {
    const require = createRequire(import.meta.url);
    const { zg2uni } = require('rabbit-node');
    if (typeof zg2uni !== 'function') throw new Error('rabbit-node has no zg2uni function');
    return {
      ok: true,
      isZawgyi: (t) => zawgyiSigns(t),
      toUnicode: (t) => zg2uni(t),
    };
  } catch (error) {
    return { ok: false, error };
  }
}

if (!fs.existsSync(source)) { console.error(`Source database not found: ${source}`); process.exit(1); }

let tools = zawgyiTools();
if (!tools.ok) {
  if (!flag('--allow-missing-zawgyi-tools')) {
    console.error(`The Zawgyi converter is not available (${tools.error.message}).
Run:  npm install --save-dev rabbit-node
or accept leaving the Zawgyi texts out with --allow-missing-zawgyi-tools.`);
    process.exit(1);
  }
  console.warn('! Zawgyi converter missing: texts that look like Zawgyi are LEFT OUT.');
  tools = { ok: false, isZawgyi: zawgyiSigns, toUnicode: () => '' };
}

const db = new DatabaseSync(source, { readOnly: true });
const words = db.prepare('SELECT docid, c0word AS word, c1definition AS definition, c2phonetic AS phonetic, c5idm AS idm FROM myandict_content ORDER BY docid').all();
const categories = db.prepare('SELECT _id AS id, english, meaning AS myanmar FROM e_category ORDER BY _id').all();
const sentences = db.prepare('SELECT _id AS id, english, meaning AS myanmar, idcategory AS category_id FROM e_sentence ORDER BY _id').all();
db.close();

const dataset = buildDataset({ words, categories, sentences, isZawgyi: tools.isZawgyi, toUnicode: tools.toUnicode });
const chunks = buildChunks(dataset);

fs.mkdirSync(outDir, { recursive: true });
for (const f of fs.readdirSync(outDir)) if (/\.sql$/.test(f) || f === 'manifest.json') fs.unlinkSync(path.join(outDir, f));
for (const c of chunks) fs.writeFileSync(path.join(outDir, c.name), c.sql);
const totalWrites = chunks.reduce((n, c) => n + c.writes, 0);
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({
  source: path.basename(source), generatedAt: new Date().toISOString(), totalWrites,
  chunks: chunks.map(({ name, table, rows, writes }) => ({ name, table, rows, writes })),
}, null, 2));

const r = dataset.report;
console.log(`source: ${r.sourceRows} entries -> ${dataset.words.length} words kept`);
console.log(`  left out: ${r.emptyDefinition} without a definition, ${r.fragments} fragments ("_natured"), ${r.skippedNoLetters} with no letters`);
console.log(`  Zawgyi: ${r.converted} phrasebook texts converted, ${r.repaired} word definitions repaired (stray kinzi signs), ${r.zawgyiLeftOut} left out; phrasebook rows dropped: ${r.phrasebookDropped}`);
console.log(`  Myanmar terms: ${dataset.terms.length}; A–Z pages: ${dataset.meta.guide_pages_en} English + ${dataset.meta.guide_pages_my} Myanmar; word of the day list: ${dataset.wotd.length}`);
console.log(`  phrasebook: ${dataset.categories.length} categories, ${dataset.sentences.length} sentences`);
console.log(`chunks: ${chunks.length} files in ${path.relative(process.cwd(), outDir) || '.'}`);
const byTable = {};
for (const c of chunks) byTable[c.table] = (byTable[c.table] || 0) + c.writes;
console.log('row writes by table:', Object.entries(byTable).map(([t, n]) => `${t}=${n}`).join(' '));
console.log(`TOTAL ${totalWrites} row writes = ${(totalWrites / 90000).toFixed(1)} days on the free plan (90,000 a day), 1 day on Workers Paid`);
