import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSeed } from '../scripts/build-seed.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jsonl = fs.readFileSync(path.join(root, 'data', 'sample-words.jsonl'), 'utf8');
const rows = jsonl.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const MYANMAR = /^[\u1000-\u109F\uAA60-\uAA7F\uA9E0-\uA9FF\s]+$/;               // Myanmar, Extended-A, Extended-B (and spaces)

test('seed.sql is generated from the data file (run `npm run seed:build` after editing it)', () => {
  const crlf = (s) => s.replace(/\r\n/g, '\n');                      // a checkout with CRLF line endings must not fail this
  assert.equal(crlf(fs.readFileSync(path.join(root, 'seed.sql'), 'utf8')), buildSeed(crlf(jsonl)));
});

test('every entry is complete and unique', () => {
  const keys = new Set();
  for (const r of rows) {
    const key = `${r.w}|${r.pos}`;
    assert.ok(!keys.has(key), `duplicate ${key}`);
    keys.add(key);
    assert.ok(r.w && r.pos && r.m.length, `incomplete ${key}`);
    for (const m of r.m) {
      assert.ok(m.d && /[.)]$/.test(m.d), `${key}: the definition should be a sentence ending in a full stop`);
      assert.ok(m.my && m.my.length, `${key}: no Myanmar word`);
    }
  }
});

test('Myanmar words are written in Myanmar script (and nothing else), without invisible characters', () => {
  for (const r of rows) {
    for (const m of r.m) {
      for (const w of m.my) {
        assert.match(w, MYANMAR, `${r.w}: "${w}" is not Myanmar text`);
        assert.ok(!/[\u200B-\u200D\u2060\uFEFF]/.test(w), `${r.w}: "${w}" contains an invisible character`);
        assert.equal(w, w.normalize('NFC'));
        assert.equal(w, w.trim());
      }
      for (const [en, my] of m.ex || []) {
        assert.ok(en && my, `${r.w}: an example needs an English sentence and its Myanmar translation`);
        assert.match(my, MYANMAR, `${r.w}: "${my}" is not Myanmar text`);
      }
    }
  }
});

test('synonyms and antonyms point at real entries, and antonyms are mutual', () => {
  const words = new Set(rows.map((r) => r.w.toLowerCase()));
  const ant = new Map(rows.map((r) => [r.w.toLowerCase(), new Set((r.ant || []).map((a) => a.toLowerCase()))]));
  for (const r of rows) {
    for (const t of [...(r.syn || []), ...(r.ant || [])]) assert.ok(words.has(t.toLowerCase()), `${r.w} -> ${t} is not an entry`);
    for (const a of r.ant || []) assert.ok(ant.get(a.toLowerCase()).has(r.w.toLowerCase()), `${r.w} / ${a} should be an antonym pair both ways`);
  }
});
