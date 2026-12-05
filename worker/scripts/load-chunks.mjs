// Loads the chunks written by scripts/import-source.mjs into D1, within a budget of row writes, and remembers what is loaded.
//
//   node scripts/load-chunks.mjs --target local                     everything, into the local development database
//   node scripts/load-chunks.mjs --target remote --max-writes 90000  as many chunks as fit in 90,000 writes, then stop
//
// D1's free plan allows 100,000 row writes a day (the budget resets at 00:00 UTC), so on that plan a big import takes a few
// days: run the same command again each day, it carries on where it stopped. On Workers Paid use --max-writes 100000000.
// Every statement is INSERT OR REPLACE, so a chunk that was cut off half way is simply loaded again. The `dict_meta` chunk is
// last: when 'generated_at' is there, the load is complete.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : fallback; };
const target = arg('--target', 'local');
const database = arg('--db', 'myandict');
const maxWrites = Number(arg('--max-writes', '90000'));
const dir = path.resolve(root, arg('--dir', 'data/build'));
if (!['local', 'remote'].includes(target)) { console.error('--target must be "local" or "remote"'); process.exit(1); }

const manifestFile = path.join(dir, 'manifest.json');
if (!fs.existsSync(manifestFile)) { console.error('No manifest.json: run scripts/import-source.mjs first.'); process.exit(1); }
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const stateFile = path.join(dir, `loaded-${target}.json`);
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { generatedAt: manifest.generatedAt, done: [] };
if (state.generatedAt !== manifest.generatedAt) { state.generatedAt = manifest.generatedAt; state.done = []; console.log('The chunks were regenerated since the last load: starting from the beginning.'); }

const wrangler = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
if (!fs.existsSync(wrangler)) { console.error('wrangler is not installed: run `npm install` in worker/.'); process.exit(1); }

let used = 0;
const pending = manifest.chunks.filter((c) => !state.done.includes(c.name));
console.log(`${state.done.length}/${manifest.chunks.length} chunks already loaded into ${target}; ${pending.length} to go (budget ${maxWrites} writes).`);
for (const chunk of pending) {
  if (used + chunk.writes > maxWrites) { console.log(`Budget reached before ${chunk.name} (${chunk.writes} writes).`); break; }
  const args = [wrangler, 'd1', 'execute', database, target === 'remote' ? '--remote' : '--local', `--file=${path.join(dir, chunk.name)}`, '--yes'];
  const started = Date.now();
  const run = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) {
    console.error(`FAILED ${chunk.name}:\n${String(run.stderr || run.stdout).split('\n').filter(Boolean).slice(-8).join('\n')}`);
    console.error('Stopping. Nothing is lost: run the command again to carry on from this chunk.');
    process.exit(1);
  }
  used += chunk.writes;
  state.done.push(chunk.name);
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  console.log(`loaded ${chunk.name} (${chunk.rows} rows, ${chunk.writes} writes, ${((Date.now() - started) / 1000).toFixed(1)}s) — ${used} writes so far`);
}
const left = manifest.chunks.filter((c) => !state.done.includes(c.name));
if (left.length) console.log(`\n${left.length} chunks (${left.reduce((n, c) => n + c.writes, 0)} writes) left. Run this command again after 00:00 UTC.`);
else console.log('\nAll chunks are loaded.');
