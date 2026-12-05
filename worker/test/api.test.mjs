import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { createDb, fixtureDataset } from './helpers/d1.mjs';

const data = fixtureDataset();
const db = createDb();
const env = { DB: db, TURNSTILE_SECRET: 'secret', TURNSTILE_SITE_KEY: 'site-key', RATE_LIMIT_SALT: 'test' };

async function get(path, e = env) {
  const res = await worker.fetch(new Request(`https://api.test${path}`), e);
  return { status: res.status, headers: res.headers, body: await res.json() };
}
async function post(path, payload, e = env) {
  const res = await worker.fetch(new Request(`https://api.test${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7' }, body: JSON.stringify(payload),
  }), e);
  return { status: res.status, headers: res.headers, body: await res.json() };
}
const q = (s) => encodeURIComponent(s);

// Turnstile is the only outside service the Worker calls: answer it here.
const realFetch = globalThis.fetch;
let turnstileOk = true;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://challenges.cloudflare.com/')) return new Response(JSON.stringify({ success: turnstileOk }), { status: 200 });
  return realFetch(url, init);
};
test.after(() => { globalThis.fetch = realFetch; });

test('health, root, unknown paths, methods and CORS', async () => {
  assert.equal((await get('/api/health')).body.status, 'ok');
  assert.equal((await get('/api/health?deep=1')).body.database, 'ok');
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/nope')).status, 404);
  assert.equal((await worker.fetch(new Request('https://api.test/api/search', { method: 'DELETE' }), env)).status, 405);
  const opt = await worker.fetch(new Request('https://api.test/api/search', { method: 'OPTIONS' }), env);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('Access-Control-Allow-Origin'), '*');
});

test('health?deep=1 answers 503 when the database is down', async () => {
  const res = await get('/api/health?deep=1', { ...env, DB: { prepare() { throw new Error('down'); } } });
  assert.equal(res.status, 503);
  assert.equal(res.body.database, 'error');
});

test('search: parameters are validated', async () => {
  assert.equal((await get('/api/search')).status, 400);
  assert.equal((await get('/api/search?q=water&lang=mrh')).status, 400);
  assert.equal((await get(`/api/search?q=${'a'.repeat(101)}`)).status, 400);
  assert.equal((await get('/api/search?q=%E2%80%8B')).status, 400);          // only a zero-width space: nothing to search
});

test('English → Myanmar search: the exact word first, then the words (and phrases) that begin with it, alphabetically', async () => {
  const r = await get('/api/search?q=go&lang=en');
  assert.equal(r.status, 200);
  const words = r.body.results.map((x) => x.word);
  assert.equal(words[0], 'go');
  assert.deepEqual(words.slice(0, 3), ['go', 'go ahead', 'go away']);
  assert.ok(words.includes('good') && words.includes('good morning'));
  assert.deepEqual(words.slice(1), [...words.slice(1)].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
  assert.equal(r.body.results[0].headline, 'သွား');
  assert.deepEqual(r.body.results[0].parts_of_speech, ['verb']);
  assert.equal(r.headers.get('Cache-Control'), 'public, max-age=300');
});

test('search results carry the pronunciation without its slashes, and the parts of speech of a word with several', async () => {
  const work = (await get('/api/search?q=work&lang=en')).body.results[0];
  assert.equal(work.phonetic, 'wɜːrk');
  assert.deepEqual(work.parts_of_speech, ['noun', 'verb']);
  assert.equal(work.headline, 'အလုပ်');
});

test('search is case-insensitive, and the quirks of a query never break it', async () => {
  assert.equal((await get('/api/search?q=WATER&lang=en')).body.results[0].word, 'water');
  assert.deepEqual((await get('/api/search?q=aids&lang=en')).body.results.map((x) => x.word), ['AIDS', 'aids']);
  for (const term of ['not', 'AND', '"', "it's", '*', '(', 'a:b', '%', '_', "'; DROP TABLE dict_words; --"]) {
    const r = await get(`/api/search?q=${q(term)}&lang=en`);
    assert.equal(r.status, 200, term);
  }
  assert.equal((await get(`/api/search?q=${q('%')}&lang=en`)).body.count, 0);        // % is text, not a wildcard
  assert.ok((await get('/api/search?q=zzzz&lang=en')).body.results.length === 0);
});

test('Myanmar → English search: the exact term first, then terms that start with it, each with its English words', async () => {
  const r = await get(`/api/search?q=${q('ရေ')}&lang=my`);
  assert.equal(r.body.results[0].term, 'ရေ');
  assert.deepEqual(r.body.results[0].words, ['water']);
  assert.deepEqual((await get(`/api/search?q=${q('ငါး')}&lang=my`)).body.results[0].words, ['fish', 'five']);
  assert.ok(r.body.results.slice(1).every((x) => x.term.startsWith('ရေ')));
  const prefix = await get(`/api/search?q=${q('သွား')}&lang=my`);
  assert.ok(prefix.body.results.some((x) => x.words.includes('go')), 'သွား finds the term သွားသည် of "go"');
});

test('Myanmar search ignores the zero-width characters that chat apps and keyboards insert', async () => {
  const plain = (await get(`/api/search?q=${q('ကျောင်း')}&lang=my`)).body.results.map((x) => x.term);
  const dirty = (await get(`/api/search?q=${q('ကျော​င်း')}&lang=my`)).body.results.map((x) => x.term);
  assert.ok(plain.length > 0);
  assert.deepEqual(dirty, plain);
});

test('word (English): IPA and a Myanmar meaning for every part of speech', async () => {
  const r = await get('/api/word?q=Water&lang=en');
  assert.equal(r.body.count, 1);
  const w = r.body.results[0];
  assert.equal(w.word, 'water');
  assert.equal(w.phonetic, 'ˈwɔːtər');
  assert.deepEqual(w.segments.map((s) => [s.pos, s.headline]), [['noun', 'ရေ']]);
  const work = (await get('/api/word?q=work&lang=en')).body.results[0];
  assert.deepEqual(work.segments.map((s) => s.pos), ['noun', 'verb']);
});

test('word: entries that differ only in case, forms, labels, phrases that begin with the word', async () => {
  const aids = (await get('/api/word?q=aids&lang=en')).body.results;
  assert.deepEqual(aids.map((e) => e.word), ['AIDS', 'aids']);
  assert.deepEqual(aids[0].segments[0].labels, ['medical']);
  assert.deepEqual(aids[1].segments.map((s) => s.form), ['plural', 'third person singular']);
  const go = await get('/api/word?q=go&lang=en');
  assert.deepEqual(go.body.related, ['go ahead', 'go away']);
  assert.equal((await get('/api/word?q=zzzz&lang=en')).body.count, 0);
});

test('word (Myanmar): the English words a term is a meaning of, each with its own meaning', async () => {
  const r = await get(`/api/word?q=${q('ရေ')}&lang=my`);
  assert.equal(r.body.count, 1);
  const res = r.body.results[0];
  assert.equal(res.term, 'ရေ');
  assert.deepEqual(res.words, ['water']);
  assert.equal(res.entries[0].word, 'water');
  assert.equal(res.entries[0].segments[0].headline, 'ရေ');
  assert.equal((await get(`/api/word?q=${q('မရှိသောစကားလုံး')}&lang=my`)).body.count, 0);
});

test('suggest: prefix autocomplete in both languages, at most 8, one per word', async () => {
  const en = (await get('/api/suggest?q=wa&lang=en')).body.suggestions;
  assert.ok(en.includes('water') && en.length <= 8);
  assert.ok(en.every((w) => w.toLowerCase().startsWith('wa')));
  assert.equal(new Set(en.map((w) => w.toLowerCase())).size, en.length);
  assert.deepEqual((await get('/api/suggest?q=aids&lang=en')).body.suggestions, ['AIDS']);
  const my = (await get(`/api/suggest?q=${q('ကျ')}&lang=my`)).body.suggestions;
  assert.ok(my.length > 0 && my.every((w) => w.startsWith('ကျ')));
  assert.deepEqual((await get('/api/suggest?q=&lang=en')).body.suggestions, []);
  assert.deepEqual((await get('/api/suggest?q=wa&lang=zz')).body.suggestions, []);
});

test('nearest: "did you mean"', async () => {
  assert.ok((await get('/api/nearest?q=watr&lang=en')).body.nearest.includes('water'));
  assert.ok((await get(`/api/nearest?q=${q('ကျောင်')}&lang=my`)).body.nearest.some((w) => w.startsWith('ကျောင်')));
  assert.deepEqual((await get('/api/nearest?q=&lang=en')).body.nearest, []);
});

test('browse: words by letter, counted from the statistics, in A–Z order', async () => {
  const en = (await get('/api/browse?letter=w&lang=en')).body;
  assert.equal(en.total, data.meta['letter:en:w']);
  assert.ok(en.words.length === Math.min(30, en.total) && en.words.every((w) => /^w/i.test(w.word)));
  assert.equal(en.words.find((w) => w.word === 'water').part_of_speech, 'noun');
  assert.deepEqual(en.words.map((w) => w.word), [...en.words.map((w) => w.word)].sort((a, b) => a.localeCompare(b)));
  assert.deepEqual((await get('/api/browse?letter=w&lang=en&page=99')).body.words, []);
  const my = (await get(`/api/browse?letter=${q('ရ')}&lang=my`)).body;
  assert.ok(my.total > 0 && my.words.every((w) => w.word.startsWith('ရ')));
  assert.equal((await get('/api/browse?lang=zz')).status, 400);
});

test('list: pages of 200 start exactly where the guides say, and span many pages in one read', async () => {
  const many = createDb({ seed: false });
  const { buildDataset, buildChunks } = await import('../scripts/lib/importer.mjs');
  const rows = Array.from({ length: 1000 }, (_, i) => ({ docid: i + 1, word: `Word${String(i).padStart(4, '0')}`, definition: `(n) ဆန်${i}။` }));
  for (const c of buildChunks(buildDataset({ words: rows }))) many.sqlite.exec(c.sql);
  const big = { ...env, DB: many };

  const guides = (await get('/api/guides?lang=en', big)).body;
  assert.equal(guides.total, 1000);
  assert.equal(guides.pages.length, 5);
  assert.deepEqual(guides.pages[1], { n: 2, first: 'Word0200', last: 'Word0399' });

  const p2 = (await get('/api/list?lang=en&page=2', big)).body;
  assert.equal(p2.words.length, 200);
  assert.equal(p2.words[0], 'Word0200');
  assert.equal(p2.words[199], 'Word0399');
  const span = (await get('/api/list?lang=en&page=2&span=3', big)).body;
  assert.equal(span.words.length, 600);
  assert.equal(span.words[599], 'Word0799');
  const last = (await get('/api/list?lang=en&page=5&span=25', big)).body;
  assert.equal(last.words.length, 200);
  assert.deepEqual((await get('/api/list?lang=en&page=99', big)).body.words, []);
  assert.equal((await get('/api/list?lang=xx')).status, 400);
});

test('list covers every word of the fixture exactly once, in database order', async () => {
  const all = [];
  const first = (await get('/api/guides?lang=en')).body;
  for (const p of first.pages) all.push(...(await get(`/api/list?lang=en&page=${p.n}`)).body.words);
  const expected = [...new Set(data.words.map((w) => w.word.toLowerCase()))];
  assert.deepEqual(all.map((w) => w.toLowerCase()), expected);
  const my = [];
  for (const p of (await get('/api/guides?lang=my')).body.pages) my.push(...(await get(`/api/list?lang=my&page=${p.n}`)).body.words);
  assert.deepEqual(my, data.terms.map((t) => t.term));
});

test('stats come from the stored counts', async () => {
  const s = (await get('/api/stats')).body;
  assert.equal(s.total_entries, data.words.length);
  assert.equal(s.unique_myanmar, data.terms.length);
  assert.equal(s.with_phonetic, data.meta.with_phonetic);
  assert.equal(s.phrasebook_sentences, 4);
  assert.ok(s.parts_of_speech[0].count >= s.parts_of_speech[1].count);
  assert.equal(s.pos_count, s.parts_of_speech.length);
});

test('word of the day: the same plain word all day, with its meaning; 404 on an empty database', async () => {
  const a = await get('/api/word-of-the-day');
  const b = await get('/api/word-of-the-day');
  assert.equal(a.status, 200);
  assert.equal(a.body.word, b.body.word);
  assert.match(a.body.word, /^[a-z]{4,10}$/);
  assert.ok(a.body.headline);
  assert.equal((await get('/api/word-of-the-day', { ...env, DB: createDb({ seed: false }) })).status, 404);
});

test('phrasebook: categories with their counts, and the sentences of a category', async () => {
  const cats = (await get('/api/phrases/categories')).body.categories;
  assert.deepEqual(cats.map((c) => [c.id, c.english, c.count]), [[1, 'GREETINGS', 2], [2, 'SHOPPING', 1], [3, 'ZAWGYI CATEGORY', 1]]);
  const one = (await get('/api/phrases?category=1')).body;
  assert.equal(one.category.myanmar, 'နှုတ်ခွန်းဆက်စကားများ');
  assert.deepEqual(one.phrases.map((p) => p.english), ['Hello !', 'How are you?']);
  assert.equal((await get('/api/phrases?category=99')).status, 404);
  assert.equal((await get('/api/phrases')).status, 400);
});

test('public-config', async () => {
  assert.equal((await get('/api/public-config')).body.turnstile_site_key, 'site-key');
});

test('POST /api/suggestions: verification, validation, storage', async () => {
  const good = { source_word: 'pagoda', source_lang: 'en', suggested_definition: 'ဘုရား', turnstile_token: 't', submitter_email: 'a@b.co' };
  assert.equal((await post('/api/suggestions', { ...good, turnstile_token: '' })).status, 400);
  assert.equal((await post('/api/suggestions', good, { ...env, TURNSTILE_SECRET: '' })).status, 500);
  turnstileOk = false;
  assert.equal((await post('/api/suggestions', good)).status, 400);
  turnstileOk = true;
  assert.equal((await post('/api/suggestions', { ...good, suggested_definition: '' })).status, 400);
  const ok = await post('/api/suggestions', good);
  assert.equal(ok.status, 201);
  const row = await db.prepare('SELECT * FROM suggestions WHERE id = ?1').bind(ok.body.id).first();
  assert.equal(row.suggested_definition, 'ဘုရား');
  assert.equal(row.status, 'new');
});

test('POST /api/feedback stores the message; the IP address is never stored', async () => {
  const ok = await post('/api/feedback', { subject: 'Hi', message: 'A typo', turnstile_token: 't', reply_requested: true, email: 'a@b.co' });
  assert.equal(ok.status, 201);
  const row = await db.prepare('SELECT * FROM feedback WHERE id = ?1').bind(ok.body.id).first();
  assert.equal(row.reply_requested, 1);
  assert.ok(!JSON.stringify(row).includes('203.0.113.7'));
  const limits = await db.prepare('SELECT key FROM rate_limits').all();
  assert.ok(limits.results.every((r) => /^[0-9a-f]{64}$/.test(r.key)), 'rate-limit keys are hashes');
});

test('rate limit: the sixth submission within an hour is refused with Retry-After', async () => {
  const own = { ...env, DB: createDb({ seed: false }) };
  const payload = { subject: 's', message: 'm', turnstile_token: 't' };
  for (let i = 0; i < 5; i++) assert.equal((await post('/api/feedback', payload, own)).status, 201);
  const sixth = await post('/api/feedback', payload, own);
  assert.equal(sixth.status, 429);
  assert.ok(Number(sixth.headers.get('Retry-After')) > 0);
});

test('an internal error answers 500 without leaking the cause', async () => {
  const res = await worker.fetch(new Request('https://api.test/api/stats'), { ...env, DB: { prepare() { throw new Error('secret database detail'); } } });
  assert.equal(res.status, 500);
  assert.ok(!(await res.text()).includes('secret database detail'));
});

test('a lookup reads only a handful of rows: the plan of every hot query uses an index', async () => {
  // EXPLAIN QUERY PLAN must show a SEARCH on the primary key, never a SCAN of the table (a scan reads every row on D1).
  const plan = (sql, ...p) => db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p).map((r) => r.detail).join(' | ');
  const hot = [
    ['SELECT word, docid, definition, phonetic FROM dict_words WHERE word = ?1 ORDER BY docid', 'go'],
    ['SELECT word, docid, definition, phonetic FROM dict_words WHERE word >= ?1 AND word < ?2 AND word != ?1 ORDER BY word, docid LIMIT ?3', 'go', 'go\u{10FFFF}', 30],
    ['SELECT word AS w FROM dict_words WHERE word >= ?1 AND word < ?2 GROUP BY word ORDER BY word LIMIT 8', 'go', 'go\u{10FFFF}'],
    ['SELECT term, words FROM dict_terms WHERE term = ?1', 'ရေ'],
    ['SELECT term, words FROM dict_terms WHERE term > ?1 AND term < ?2 ORDER BY term LIMIT ?3', 'ရေ', 'ရေ\u{10FFFF}', 30],
    ['SELECT word FROM dict_words WHERE (word, docid) >= (?1, ?2) AND (word, docid) < (?3, ?4) GROUP BY word ORDER BY word', 'a', 1, 'b', 1],
    ['SELECT word, docid FROM dict_wotd WHERE n = ?1', 3],
  ];
  for (const [sql, ...p] of hot) assert.ok(!/\bSCAN\b/.test(plan(sql, ...p)), `${sql}\n  -> ${plan(sql, ...p)}`);
});
