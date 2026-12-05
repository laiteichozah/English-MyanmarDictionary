import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDataset, buildChunks, compareNoCase, repairKinzi, PAGE_SIZE, MAX_WORDS_PER_TERM } from '../scripts/lib/importer.mjs';
import { createDb, fixtureWords, fixturePhrasebook, fixtureDataset, stubZawgyi } from './helpers/d1.mjs';

const data = fixtureDataset();
const wordsOf = (d) => d.words.map((w) => w.word);

test('entries that cannot be shown are left out, and the report says how many', () => {
  const w = wordsOf(data);
  assert.ok(!w.includes('nodefinition') && !w.includes('_natured'));
  assert.ok(w.includes('AIDS') && w.includes('aids') && w.includes('go away'));
  assert.equal(data.report.emptyDefinition, 1);
  assert.equal(data.report.fragments, 1);
  assert.equal(data.words.length, fixtureWords().length - 3);                            // + the Zawgyi-ordered word, below
});

test('words are sorted the way SQLite sorts NOCASE, with the source id as tie-break', () => {
  for (let i = 1; i < data.words.length; i++) {
    const a = data.words[i - 1], b = data.words[i];
    assert.ok(compareNoCase(a.word, b.word) < 0 || (compareNoCase(a.word, b.word) === 0 && a.docid < b.docid), `${a.word} / ${b.word}`);
  }
  const i = wordsOf(data).indexOf('AIDS');
  assert.equal(data.words[i + 1].word, 'aids');                                        // same word, different case: neighbours
});

test('repairKinzi puts the kinzi where Unicode wants it, and leaves a sign it cannot place', () => {
  assert.equal(repairKinzi('သဘောၤ'), 'သင်္ဘော');                       // ship
  assert.equal(repairKinzi('သချာၤ'), 'သင်္ချာ');                       // mathematics: the base consonant has a medial
  assert.equal(repairKinzi('အဂါၤ'), 'အင်္ဂါ');                          // Tuesday
  assert.equal(repairKinzi('အကျႌ'), 'အင်္ကျီ');                         // shirt: the sign carries a vowel
  assert.equal(repairKinzi('တနၤ'), 'တင်္န');                            // a sign after a plain consonant
  assert.equal(repairKinzi('(n) သဘောၤ နှင့် သချာၤ'), '(n) သင်္ဘော နှင့် သင်္ချာ');   // several in one text
  assert.equal(repairKinzi('သင်္ဘော'), 'သင်္ဘော');                      // clean text is untouched
  assert.equal(repairKinzi('ၤ(n) အထစ်'), 'ၤ(n) အထစ်');                  // nothing to attach to: left, and then rejected as Zawgyi
});

test('Zawgyi: words are repaired but never converted; the phrasebook is converted; anything still Zawgyi is left out', () => {
  // a word with a stray kinzi sign is repaired
  assert.equal(data.words.find((w) => w.word === 'zawgyi test').definition, '(n) သင်္ဘော။');
  assert.deepEqual(data.terms.find((t) => t.term === 'သင်္ဘော').words, ['ship', 'zawgyi test']);   // joins the term of "ship"
  // a word whose text is really in Zawgyi order is dropped, not converted (the converter damages Unicode)
  assert.ok(!data.words.some((w) => w.word === 'broken zawgyi'));
  assert.equal(data.report.repaired, 1);
  assert.ok(data.report.zawgyiLeftOut >= 1);
  // the phrasebook is genuine Zawgyi: converted
  assert.equal(data.categories.find((c) => c.id === 3).myanmar, 'ရေ');
  assert.equal(data.sentences.find((s) => s.id === 4).myanmar, 'ရေ');
  assert.equal(data.report.converted, 2);

  // the converter is never called for a word, even when one is available
  let calls = 0;
  buildDataset({ words: fixtureWords(), isZawgyi: stubZawgyi.isZawgyi, toUnicode: (t) => { calls++; return stubZawgyi.toUnicode(t); } });
  assert.equal(calls, 0);

  // a phrasebook text that is still Zawgyi after conversion is left out, never shown garbled; so is its category's sentences
  const stuck = buildDataset({ words: fixtureWords(), ...fixturePhrasebook(), isZawgyi: stubZawgyi.isZawgyi, toUnicode: () => '' });
  assert.ok(!stuck.categories.some((c) => c.id === 3));
  assert.ok(!stuck.sentences.some((s) => s.category_id === 3));
  const half = buildDataset({ words: [], ...fixturePhrasebook(), isZawgyi: stubZawgyi.isZawgyi, toUnicode: () => 'ေရ' });
  assert.ok(!half.sentences.some((s) => s.id === 4), 'a conversion that leaves a Zawgyi sign is rejected');
});

test('a phrasebook sentence needs both languages and a category that exists', () => {
  assert.deepEqual(data.sentences.map((s) => s.id), [1, 2, 3, 4]);                      // 5 is an orphan
  assert.deepEqual(data.categories.map((c) => c.id), [1, 2, 3]);
});

test('Myanmar terms: found by a piece of a definition, main meaning first, then shortest English word, capped', () => {
  const water = data.terms.find((t) => t.term === 'ရေ');
  assert.deepEqual(water.words, ['water']);
  assert.deepEqual(data.terms.find((t) => t.term === 'ငါး').words, ['fish', 'five']);         // a gloss shared by two words: same length, so alphabetical
  const many = Array.from({ length: 100 }, (_, i) => ({ docid: i + 1, word: `w${String(i).padStart(3, '0')}`, definition: '(n) ဘုံ။' }));
  const capped = buildDataset({ words: many });
  assert.equal(capped.terms[0].words.length, MAX_WORDS_PER_TERM);
  for (let i = 1; i < data.terms.length; i++) assert.ok(Buffer.compare(Buffer.from(data.terms[i - 1].term), Buffer.from(data.terms[i].term)) < 0);
  // the word whose FIRST meaning a term is comes before a shorter word that only lists it further on
  const ranked = buildDataset({ words: [
    { docid: 1, word: 'ab', definition: '(n) ပထမ။ ဘုံ။' },
    { docid: 2, word: 'cdef', definition: '(n) ဘုံ။' },
  ] }).terms.find((t) => t.term === 'ဘုံ');
  assert.deepEqual(ranked.words, ['cdef', 'ab']);
});

test('statistics are computed once, at import', () => {
  assert.equal(data.meta.total_words, data.words.length);
  assert.equal(data.meta.myanmar_terms, data.terms.length);
  assert.ok(data.meta['pos:noun'] > 50 && data.meta['pos:verb'] > 20);
  assert.equal(data.meta['letter:en:a'], data.words.filter((w) => /^a/i.test(w.word)).length);
  assert.equal(data.meta.with_phonetic, data.words.filter((w) => w.phonetic).length);
});

test('word of the day: a fixed list of plain words, never an abbreviation, a form, a phrase or a blocked word', () => {
  assert.ok(data.wotd.length > 50);
  const by = new Map(data.words.map((w) => [`${w.word}#${w.docid}`, w]));
  for (const p of data.wotd) {
    assert.match(p.word, /^[a-z]{4,10}$/);
    assert.ok(by.has(`${p.word}#${p.docid}`));
  }
  const risky = buildDataset({ words: [
    { docid: 1, word: 'murder', definition: '(n) လူသတ်မှု။', phonetic: '/x/' },
    { docid: 2, word: 'wicked', definition: '(adj) (derog) ဆိုးသော။', phonetic: '/x/' },
    { docid: 3, word: 'garden', definition: '(n) ဥယျာဉ်။', phonetic: '/x/' },
  ] });
  assert.deepEqual(risky.wotd.map((p) => p.word), ['garden']);
  assert.deepEqual(fixtureDataset().wotd, data.wotd, 'the same data gives the same list');
});

test('guides: every page starts where the database says the previous one ended', () => {
  const many = buildDataset({ words: Array.from({ length: 1000 }, (_, i) => ({ docid: i + 1, word: `word${String(i).padStart(4, '0')}`, definition: `(n) ဆန်${i}။` })) });
  const en = many.guides.filter((g) => g.lang === 'en');
  assert.equal(en.length, Math.ceil(1000 / PAGE_SIZE));
  assert.deepEqual(en.map((g) => g.first_key), [0, 200, 400, 600, 800].map((i) => `word${String(i).padStart(4, '0')}`));
  assert.equal(en[1].last_key, 'word0399');
  assert.ok(many.guides.filter((g) => g.lang === 'my').length >= 1);
});

test('chunks: limited in size, counted in row writes, statistics last, and loadable', () => {
  const chunks = buildChunks(data, { rowsPerChunk: 50 });
  assert.ok(chunks.length > 5);
  assert.equal(chunks[chunks.length - 1].table, 'dict_meta');
  for (const c of chunks) {
    assert.ok(c.rows <= 50);
    assert.equal(c.writes, c.rows * (c.table === 'phrases' ? 2 : 1), `${c.name}: one write a row (two for the indexed phrases table)`);
    for (const statement of c.sql.split(/;\n(?=INSERT)/)) assert.ok(Buffer.byteLength(statement) < 100_000, 'D1 refuses statements over 100 KB');
  }
  assert.equal(chunks.filter((c) => c.table === 'dict_words').reduce((n, c) => n + c.rows, 0), data.words.length);

  // loading the chunks reproduces the dataset
  const db = createDb({ seed: false });
  for (const c of chunks) db.sqlite.exec(c.sql);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM dict_words').get().n, data.words.length);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM dict_terms').get().n, data.terms.length);
  assert.equal(db.sqlite.prepare("SELECT value FROM dict_meta WHERE key = 'total_words'").get().value, String(data.words.length));
  // a chunk loaded twice changes nothing
  db.sqlite.exec(chunks[0].sql);
  assert.equal(db.sqlite.prepare('SELECT COUNT(*) n FROM dict_words').get().n, data.words.length);
});

test("text with quotes and Myanmar is written as SQL that reads back exactly", () => {
  const nasty = buildDataset({ words: [{ docid: 1, word: "it's", definition: "(n) ဆန်။ 'quoted' \"double\"", phonetic: '/ɪts/' }] });
  const db = createDb({ seed: false });
  for (const c of buildChunks(nasty)) db.sqlite.exec(c.sql);
  const row = db.sqlite.prepare('SELECT * FROM dict_words').get();
  assert.equal(row.word, "it's");
  assert.equal(row.definition, "(n) ဆန်။ 'quoted' \"double\"");
});

test('the real importer reads zero-width characters and spaces out of every text', () => {
  const d = buildDataset({ words: [{ docid: 1, word: '  spaced​  out ', definition: '(n) ရေ​   ။', phonetic: ' /x/ ' }] });
  assert.equal(d.words[0].word, 'spaced out');
  assert.equal(d.words[0].definition, '(n) ရေ ။');
  assert.equal(d.words[0].phonetic, '/x/');
});
