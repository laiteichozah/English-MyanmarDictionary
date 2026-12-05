import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { createDb } from './helpers/d1.mjs';

const db = createDb();
const env = { DB: db, TURNSTILE_SECRET: 'secret', TURNSTILE_SITE_KEY: 'site-key', RATE_LIMIT_SALT: 'test' };

async function get(path, e = env) {
  const res = await worker.fetch(new Request(`https://api.test${path}`), e);
  const body = await res.json();
  return { status: res.status, headers: res.headers, body };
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
  if (String(url).startsWith('https://challenges.cloudflare.com/')) {
    return new Response(JSON.stringify({ success: turnstileOk }), { status: 200 });
  }
  return realFetch(url, init);
};
test.after(() => { globalThis.fetch = realFetch; });

test('health, root, unknown paths, methods and CORS', async () => {
  assert.equal((await get('/api/health')).body.status, 'ok');
  const deep = await get('/api/health?deep=1');
  assert.equal(deep.body.database, 'ok');
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/nope')).status, 404);
  const del = await worker.fetch(new Request('https://api.test/api/search', { method: 'DELETE' }), env);
  assert.equal(del.status, 405);
  const opt = await worker.fetch(new Request('https://api.test/api/search', { method: 'OPTIONS' }), env);
  assert.equal(opt.status, 204);
  assert.equal(opt.headers.get('Access-Control-Allow-Origin'), '*');
});

test('health?deep=1 answers 503 when the database is down', async () => {
  const broken = { prepare() { throw new Error('down'); } };
  const res = await get('/api/health?deep=1', { ...env, DB: broken });
  assert.equal(res.status, 503);
  assert.equal(res.body.database, 'error');
});

test('search: parameters are validated', async () => {
  assert.equal((await get('/api/search')).status, 400);
  assert.equal((await get('/api/search?q=water&lang=mrh')).status, 400);
  assert.equal((await get(`/api/search?q=${'a'.repeat(101)}`)).status, 400);
  assert.equal((await get('/api/search?q=%E2%80%8B')).status, 400);          // only a zero-width space: nothing to search
});

test('English → Myanmar search: the exact word first, then the words that begin with it', async () => {
  const r = await get('/api/search?q=go&lang=en');
  assert.equal(r.status, 200);
  const words = r.body.results.map((x) => x.english_word);
  assert.equal(words[0], 'go');
  assert.ok(words.includes('good') && words.includes('good morning') && words.includes('good night'));
  assert.deepEqual(r.body.results[0].myanmar_words, ['သွား']);
  assert.equal(r.body.results[0].part_of_speech, 'verb');
  assert.equal(r.headers.get('Cache-Control'), 'public, max-age=300');
});

test('English search: every word of the query must start a word of the headword; case does not matter', async () => {
  const words = (await get('/api/search?q=GOOD%20mor&lang=en')).body.results.map((x) => x.english_word);
  assert.deepEqual(words, ['good morning']);
});

test('English search: FTS operators and quotes in the query are just text', async () => {
  for (const term of ['not', 'AND', 'OR', 'NEAR', '"', 'go"', '*', '(', 'a:b', '-x']) {
    const r = await get(`/api/search?q=${q(term)}&lang=en`);
    assert.ok(r.status === 200 || r.status === 400, `${term} -> ${r.status}`);
  }
  const r = await get(`/api/search?q=${q('%')}&lang=en`);
  assert.equal(r.body.count, 0);
});

test('Myanmar → English search: by prefix, then by any part of the word', async () => {
  const exact = await get(`/api/search?q=${q('ရေ')}&lang=my`);
  assert.equal(exact.body.results[0].english_word, 'water');
  assert.equal(exact.body.results[0].myanmar_word, 'ရေ');

  const inner = await get(`/api/search?q=${q('နွေး')}&lang=my`);                  // inside ရေနွေးကြမ်း (tea)
  assert.ok(inner.body.results.some((x) => x.english_word === 'tea' && x.myanmar_word === 'ရေနွေးကြမ်း'));
});

test('Myanmar search ignores zero-width characters that chat apps and keyboards insert', async () => {
  const plain = (await get(`/api/search?q=${q('ကျောင်း')}&lang=my`)).body.results.map((x) => x.english_word);
  const dirty = (await get(`/api/search?q=${q('ကျော\u200Bင်း')}&lang=my`)).body.results.map((x) => x.english_word);
  assert.ok(plain.includes('school'));
  assert.deepEqual(dirty, plain);
});

test('homographs: one Myanmar word, several English words', async () => {
  const r = await get(`/api/word?q=${q('နေ')}&lang=my`);
  const english = r.body.results.map((x) => x.english_word).sort();
  assert.ok(english.includes('sun') && english.includes('live'), english.join());
});

test('word (English): senses, translations, examples with translation, IPA, related words', async () => {
  const r = await get('/api/word?q=Water&lang=en');
  assert.equal(r.body.count, 1);
  const w = r.body.results[0];
  assert.equal(w.english_word, 'water');
  assert.equal(w.myanmar_word, 'ရေ');
  assert.equal(w.pronunciation.ipa, 'ˈwɔːtər');
  assert.equal(w.meanings.length, 1);
  assert.deepEqual(w.meanings[0].translations, ['ရေ']);
  assert.deepEqual(w.meanings[0].examples[0], { text: 'Please give me some water.', translation: 'ရေ နည်းနည်း ပေးပါ။' });
  assert.ok(Array.isArray(r.body.related) && !r.body.related.includes('water'));
  const good = await get('/api/word?q=good&lang=en');
  assert.deepEqual(good.body.related, ['good morning', 'good night']);             // other headwords that start with "goo"
});

test('word: several senses, several parts of speech, usage notes, antonyms', async () => {
  const rice = (await get('/api/word?q=rice&lang=en')).body.results[0];
  assert.deepEqual(rice.meanings.map((m) => m.translations[0]), ['ဆန်', 'ထမင်း']);

  const work = (await get('/api/word?q=work&lang=en')).body.results;
  assert.deepEqual(work.map((x) => x.part_of_speech), ['noun', 'verb']);
  assert.equal(work[1].pronunciation.ipa, 'wɜːrk');                                    // the verb entry shares the noun's IPA

  const teacher = (await get('/api/word?q=teacher&lang=en')).body.results[0];
  assert.deepEqual(teacher.meanings[0].translations, ['ဆရာ', 'ဆရာမ']);
  assert.match(teacher.meanings[0].usage_note, /male teacher/);

  const good = (await get('/api/word?q=good&lang=en')).body.results[0];
  assert.deepEqual(good.meanings[0].antonyms, ['bad']);
});

test('word: unknown word and unapproved entries', async () => {
  const none = await get('/api/word?q=zzzz&lang=en');
  assert.equal(none.status, 200);
  assert.equal(none.body.count, 0);
  const own = createDb();
  own.sqlite.exec(`UPDATE entries SET status = 'archived' WHERE headword = 'water' AND language_id = 1`);
  assert.equal((await get('/api/word?q=water&lang=en', { ...env, DB: own })).body.count, 0);
  own.sqlite.exec(`UPDATE entries SET status = 'pending' WHERE headword = 'ရေ'`);
  assert.equal((await get(`/api/word?q=${q('ရေ')}&lang=my`, { ...env, DB: own })).body.count, 0);
});

test('suggest: prefix autocomplete in both languages, at most 8', async () => {
  const en = (await get('/api/suggest?q=wa&lang=en')).body.suggestions;
  assert.ok(en.includes('water') && en.length <= 8);
  assert.ok(en.every((w) => w.toLowerCase().startsWith('wa')));
  const my = (await get(`/api/suggest?q=${q('ကျ')}&lang=my`)).body.suggestions;
  assert.ok(my.includes('ကျောင်း') && my.every((w) => w.startsWith('ကျ')));
  assert.deepEqual((await get('/api/suggest?q=&lang=en')).body.suggestions, []);
  assert.deepEqual((await get('/api/suggest?q=wa&lang=zz')).body.suggestions, []);
});

test('nearest: "did you mean"', async () => {
  assert.ok((await get('/api/nearest?q=watr&lang=en')).body.nearest.includes('water'));
  assert.ok((await get(`/api/nearest?q=${q('ကျောင်')}&lang=my`)).body.nearest.includes('ကျောင်း'));
  assert.deepEqual((await get('/api/nearest?q=&lang=en')).body.nearest, []);
});

test('browse: letters, paging and totals', async () => {
  const en = (await get('/api/browse?letter=w&lang=en')).body;
  assert.ok(en.total >= 10 && en.words.length === Math.min(30, en.total));
  assert.ok(en.words.every((w) => w.word.toLowerCase().startsWith('w')));
  assert.ok(en.words.find((w) => w.word === 'water').part_of_speech === 'noun');
  const sorted = [...en.words].sort((a, b) => a.word.localeCompare(b.word));
  assert.deepEqual(en.words.map((w) => w.word), sorted.map((w) => w.word));
  assert.deepEqual((await get('/api/browse?letter=w&lang=en&page=99')).body.words, []);

  const my = (await get(`/api/browse?letter=${q('က')}&lang=my`)).body;
  assert.ok(my.total > 0 && my.words.every((w) => w.word.startsWith('က')));
  assert.equal((await get('/api/browse?lang=zz')).status, 400);
});

test('stats match the data', async () => {
  const s = (await get('/api/stats')).body;
  assert.equal(s.total_entries, 184);
  assert.equal(s.with_definition, 184);
  assert.ok(s.unique_english > 150 && s.unique_myanmar > 150);
  assert.ok(s.with_example > 40);
  assert.equal(s.parts_of_speech.reduce((n, p) => n + p.count, 0) >= s.total_entries, true);
});

test('word of the day: the same word all day, always with a Myanmar translation', async () => {
  const a = await get('/api/word-of-the-day');
  const b = await get('/api/word-of-the-day');
  assert.equal(a.status, 200);
  assert.equal(a.body.english_word, b.body.english_word);
  assert.ok(a.body.myanmar_word && a.body.definition);
  const empty = await get('/api/word-of-the-day', { ...env, DB: createDb({ seed: false }) });
  assert.equal(empty.status, 404);
});

test('sitemap-words lists every headword once', async () => {
  const en = (await get('/api/sitemap-words?lang=en')).body;
  assert.equal(en.words.length, en.total);
  assert.equal(new Set(en.words.map((w) => w.word.toLowerCase())).size, en.total);
  const page = (await get('/api/sitemap-words?lang=my&offset=2&limit=3')).body;
  assert.equal(page.words.length, 3);
  assert.equal((await get('/api/sitemap-words?lang=xx')).status, 400);
});

test('public-config', async () => {
  assert.equal((await get('/api/public-config')).body.turnstile_site_key, 'site-key');
});

test('POST /api/suggestions: verification, validation, storage', async () => {
  const good = { source_word: 'pagoda', source_lang: 'en', suggested_definition: 'ဘုရား', turnstile_token: 't', submitter_email: 'a@b.co' };
  const noToken = await post('/api/suggestions', { ...good, turnstile_token: '' });
  assert.equal(noToken.status, 400);
  const noSecret = await post('/api/suggestions', good, { ...env, TURNSTILE_SECRET: '' });
  assert.equal(noSecret.status, 500);

  turnstileOk = false;
  assert.equal((await post('/api/suggestions', good)).status, 400);
  turnstileOk = true;

  assert.equal((await post('/api/suggestions', { ...good, suggested_definition: '' })).status, 400);
  const ok = await post('/api/suggestions', good);
  assert.equal(ok.status, 201);
  const row = await db.prepare('SELECT * FROM suggestions WHERE id = ?1').bind(ok.body.id).first();
  assert.equal(row.suggested_definition, 'ဘုရား');
  assert.equal(row.status, 'new');
  assert.ok(!('turnstile_token' in row));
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
  const broken = { prepare() { throw new Error('secret database detail'); } };
  const res = await worker.fetch(new Request('https://api.test/api/stats'), { ...env, DB: broken });
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.ok(!text.includes('secret database detail'));
});
