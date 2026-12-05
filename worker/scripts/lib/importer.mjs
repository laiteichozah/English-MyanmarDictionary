// Turns the rows of the source dictionary database into the tables of this project (migrations/0003_dictionary.sql), as SQL
// files small enough to load into D1 a few at a time. Pure: no files, no database, no network (scripts/import-source.mjs does
// the reading and writing), so test/importer.test.mjs can run all of it on a few rows.
//
// What it does with the source rows:
//   - drops entries with no definition (about 7,000 of 64,000 have none) and the "_natured" style fragments;
//   - normalises every text (NFC, no zero-width characters, single spaces), and converts Zawgyi text to Unicode;
//   - builds the Myanmar search terms (definition.mjs: glossTerms), the page guides of the A–Z lists, the statistics, and the
//     word-of-the-day list, so that none of them has to be computed (or counted by scanning) when a visitor asks.
//
// Why it is built this way: D1's free plan allows 100,000 row writes a day and counts every index entry as a write. So every
// table is WITHOUT ROWID (the primary key IS the table: one write a row), nothing is indexed twice, and each chunk reports how
// many writes it costs, so that the loader can stay within a daily budget.

import { normalizeText } from '../../src/lib.mjs';
import { glossTerms, parseDefinition } from '../../src/definition.mjs';

export const PAGE_SIZE = 200;                 // words (or terms) per page of the A–Z lists
export const MAX_WORDS_PER_TERM = 40;         // a Myanmar term lists at most this many English words
export const WOTD_COUNT = 365;

const SEP = '\u001f';
const MYANMAR = /[က-႟]/;

/** SQLite's NOCASE order: ASCII letters folded, then the UTF-8 bytes compared. Page boundaries must agree with the database. */
const nocaseKey = (s) => Buffer.from(s.replace(/[A-Z]/g, (c) => c.toLowerCase()), 'utf8');
export const compareNoCase = (a, b) => Buffer.compare(nocaseKey(a), nocaseKey(b));
export const compareBinary = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

const cleanText = (value) => normalizeText(value);

// Zawgyi writes the kinzi (the "င်္" above a letter, as in သင်္ဘော "ship") as one sign placed AFTER the syllable: ၤ (U+1064), or
// with a vowel: ႋ = +ိ, ႌ = +ီ, ႍ = +ံ. The source dictionary's word table is Unicode apart from these stray signs ("သဘောၤ").
// Unicode puts the kinzi BEFORE the syllable's base consonant: find that consonant (walking back over its medials and vowel signs)
// and write the kinzi there. A sign with no consonant to attach to is left as it is, and the text is then rejected as Zawgyi.
const KINZI = 'င်္';
const KINZI_SIGNS = { 'ၤ': '', 'ႋ': 'ိ', 'ႌ': 'ီ', 'ႍ': 'ံ' };
export function repairKinzi(text) {
  let out = String(text);
  for (let guard = 0; guard < 50; guard++) {
    const m = /[ၤႋ-ႍ]/.exec(out);
    if (!m) break;
    let j = m.index;
    while (j > 0 && /[ါ-ှ]/.test(out[j - 1])) j--;
    if (j === 0 || !/[က-အ]/.test(out[j - 1])) break;
    const base = j - 1;
    out = out.slice(0, base) + KINZI + out.slice(base, m.index) + KINZI_SIGNS[m[0]] + out.slice(m.index + 1);
  }
  return out;
}

/** Words that must never be "the word of the day": the labels the dictionary itself puts on them, and a short list of words. */
const BAD_LABELS = /^(derog|vulg|vulgar|offens|offensive|taboo|slang|sl|rude)/;
const BAD_WORDS = new Set(['fuck', 'fucking', 'shit', 'bitch', 'bastard', 'cunt', 'dick', 'cock', 'pussy', 'whore', 'slut', 'nigger', 'nigga', 'rape', 'rapist', 'sex', 'porn', 'pornography', 'masturbate', 'masturbation', 'penis', 'vagina', 'breast', 'nipple', 'anus', 'orgasm', 'prostitute', 'prostitution', 'erotic', 'genital', 'genitals', 'condom', 'kill', 'murder', 'suicide', 'corpse', 'drug', 'cocaine', 'heroin', 'terrorist', 'terrorism']);

/**
 * @param {object} input
 * @param {{docid:number, word:string, definition:string, phonetic?:string, idm?:number|null}[]} input.words  source rows
 * @param {{id:number, english:string, myanmar:string}[]} [input.categories]
 * @param {{id:number, english:string, myanmar:string, category_id:number}[]} [input.sentences]
 * @param {(text:string)=>boolean} [input.isZawgyi]   true when a text is Zawgyi (default: nothing is)
 * @param {(text:string)=>string} [input.toUnicode]   Zawgyi -> Unicode
 */
export function buildDataset({ words: source, categories = [], sentences = [], isZawgyi = () => false, toUnicode = (s) => s }) {
  const report = { sourceRows: source.length, emptyDefinition: 0, fragments: 0, converted: 0, repaired: 0, zawgyiLeftOut: 0, skippedNoLetters: 0 };
  // The word table is Unicode with stray kinzi signs: those are repaired, and the text is NEVER passed through the Zawgyi converter
  // (which damages Unicode: "စိတ်" becomes "စိတျ"). The phrasebook is genuine Zawgyi: converted, then repaired. Either way, a text
  // that still has a Zawgyi sign afterwards is left out rather than shown garbled.
  const fixWord = (text) => {
    const t = String(text == null ? '' : text);
    if (!isZawgyi(t)) return cleanText(t);
    const repaired = repairKinzi(t);
    if (isZawgyi(repaired)) { report.zawgyiLeftOut++; return ''; }
    report.repaired++;
    return cleanText(repaired);
  };
  const fixPhrase = (text) => {
    const t = String(text == null ? '' : text);
    if (!isZawgyi(t)) return cleanText(t);
    const converted = repairKinzi(toUnicode(t));
    if (!converted || isZawgyi(converted)) { report.zawgyiLeftOut++; return ''; }
    report.converted++;
    return cleanText(converted);
  };

  // ── words ──
  const words = [];
  for (const row of source) {
    const word = cleanText(row.word);
    const definition = fixWord(row.definition);
    if (!definition) { if (!cleanText(row.definition)) report.emptyDefinition++; continue; }      // (a Zawgyi text left out is counted in zawgyiLeftOut)
    if (!word || word.startsWith('_')) { report.fragments++; continue; }
    if (!/[\p{L}\p{N}]/u.test(word)) { report.skippedNoLetters++; continue; }
    const phonetic = cleanText(row.phonetic || '');
    words.push({ docid: row.docid, word, definition, phonetic, idm: row.idm == null ? null : row.idm });
  }
  words.sort((a, b) => compareNoCase(a.word, b.word) || a.docid - b.docid);

  // ── Myanmar terms: term -> the English headwords it is a meaning of ──
  // Order: the words whose FIRST meaning it is come first (for "ရေ", "water" before a rare word that merely lists it), then the
  // shorter English words, then alphabetically.
  const byTerm = new Map();
  for (const w of words) {
    const found = glossTerms(w.definition);
    found.forEach((term, i) => {
      if (!byTerm.has(term)) byTerm.set(term, new Map());
      const list = byTerm.get(term);
      const primary = i === 0;
      if (!list.has(w.word) || (primary && !list.get(w.word))) list.set(w.word, primary);
    });
  }
  const terms = [...byTerm.entries()].map(([term, list]) => ({
    term,
    words: [...list.entries()]
      .sort((x, y) => Number(y[1]) - Number(x[1]) || x[0].length - y[0].length || compareNoCase(x[0], y[0]))
      .slice(0, MAX_WORDS_PER_TERM).map(([w]) => w),
  })).sort((x, y) => compareBinary(x.term, y.term));

  // ── guides: where each page of the A–Z lists starts ──
  const guides = [];
  for (let i = 0, n = 1; i < words.length; i += PAGE_SIZE, n++) {
    const last = words[Math.min(i + PAGE_SIZE, words.length) - 1];
    guides.push({ lang: 'en', n, first_key: words[i].word, first_docid: words[i].docid, last_key: last.word });
  }
  for (let i = 0, n = 1; i < terms.length; i += PAGE_SIZE, n++) {
    guides.push({ lang: 'my', n, first_key: terms[i].term, first_docid: 0, last_key: terms[Math.min(i + PAGE_SIZE, terms.length) - 1].term });
  }

  // ── statistics (counting 57,000 rows on every visit to the About page would cost more reads than the free plan allows) ──
  const meta = {};
  const bump = (key) => { meta[key] = (meta[key] || 0) + 1; };
  const distinct = new Set();
  const segmentsOf = new Map();
  for (const w of words) {
    distinct.add(w.word.toLowerCase());
    bump(`letter:en:${firstLetter(w.word)}`);
    if (w.phonetic) bump('with_phonetic');
    const segs = parseDefinition(w.definition);
    segmentsOf.set(w, segs);
    if (segs.some((s) => s.pos === 'idiom') || /\s/.test(w.word)) bump('phrases_and_idioms');
    for (const pos of new Set(segs.map((s) => s.pos || 'other'))) bump(`pos:${pos}`);
  }
  for (const t of terms) bump(`letter:my:${firstLetter(t.term)}`);
  meta.total_words = words.length;
  meta.distinct_words = distinct.size;
  meta.myanmar_terms = terms.length;
  meta.guide_pages_en = guides.filter((g) => g.lang === 'en').length;
  meta.guide_pages_my = guides.filter((g) => g.lang === 'my').length;

  // ── word of the day: a fixed list, so that picking today's word is one read ──
  const candidates = words.filter((w) => {
    if (!/^[a-z]{4,10}$/.test(w.word) || !w.phonetic || w.definition.length > 160 || BAD_WORDS.has(w.word)) return false;
    const segs = segmentsOf.get(w);
    // every meaning has a part of speech (so the card can show one), and none is a form, an abbreviation, an idiom or labelled rude
    if (!segs.length || segs.some((s) => !s.pos || s.form || s.pos === 'abbreviation' || s.pos === 'idiom' || s.labels.some((l) => BAD_LABELS.test(l)))) return false;
    return glossTerms(w.definition).length > 0;
  });
  // a fixed shuffle (a multiplicative walk through the list), not a random one: the same data gives the same list
  const wotd = [];
  const step = coprimeStep(candidates.length);
  for (let i = 0, at = 0; i < Math.min(WOTD_COUNT, candidates.length); i++, at = (at + step) % candidates.length) {
    wotd.push({ n: i, word: candidates[at].word, docid: candidates[at].docid });
  }
  meta.wotd_count = wotd.length;

  // ── the phrasebook ──
  // A sentence (or category) without both languages is of no use, and a sentence needs its category.
  const cats = categories.map((c) => ({ id: c.id, english: cleanText(c.english), myanmar: fixPhrase(c.myanmar) })).filter((c) => c.english && c.myanmar);
  const known = new Set(cats.map((c) => c.id));
  const sents = sentences.map((s) => ({ id: s.id, category_id: s.category_id, english: cleanText(s.english), myanmar: fixPhrase(s.myanmar) }))
    .filter((s) => s.english && s.myanmar && known.has(s.category_id));
  report.phrasebookDropped = categories.length - cats.length + sentences.length - sents.length;
  meta.phrasebook_categories = cats.length;
  meta.phrasebook_sentences = sents.length;

  return { words, terms, guides, meta, wotd, categories: cats, sentences: sents, report };
}

function firstLetter(text) {
  const c = Array.from(text)[0] || '';
  return /[A-Za-z]/.test(c) ? c.toLowerCase() : MYANMAR.test(c) ? c : '#';
}

function coprimeStep(n) {
  if (n <= 1) return 1;
  let step = Math.max(1, Math.floor(n * 0.6180339887));
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  while (gcd(step, n) !== 1) step++;
  return step;
}

// ── SQL ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

const q = (v) => (v == null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const MAX_STATEMENT_BYTES = 60_000;           // D1 refuses statements over 100 KB
const MAX_STATEMENT_ROWS = 40;

/** INSERT statements for a set of rows: several rows each, never more than MAX_STATEMENT_BYTES. */
function inserts(table, columns, rows) {
  const out = [];
  let batch = [];
  let bytes = 0;
  const flush = () => { if (batch.length) out.push(`INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES\n${batch.join(',\n')};`); batch = []; bytes = 0; };
  for (const row of rows) {
    const tuple = `(${columns.map((c) => q(row[c])).join(', ')})`;
    const size = Buffer.byteLength(tuple);
    if (batch.length && (bytes + size > MAX_STATEMENT_BYTES || batch.length >= MAX_STATEMENT_ROWS)) flush();
    batch.push(tuple);
    bytes += size;
  }
  flush();
  return out;
}

/**
 * The load plan: a list of chunks { name, table, rows, writes, sql }. `writes` is what the chunk costs on D1's free plan
 * (one per row of a WITHOUT ROWID table; two per row of `phrases`, which has an index). The statistics come last: they are
 * what says "the load is complete".
 */
export function buildChunks(dataset, { rowsPerChunk = 5000 } = {}) {
  const chunks = [];
  const add = (table, columns, rows, writesPerRow = 1) => {
    for (let i = 0, n = 1; i < rows.length; i += rowsPerChunk, n++) {
      const part = rows.slice(i, i + rowsPerChunk);
      chunks.push({
        name: `${String(chunks.length + 1).padStart(3, '0')}-${table}-${String(n).padStart(3, '0')}.sql`,
        table, rows: part.length, writes: part.length * writesPerRow,
        sql: inserts(table, columns, part).join('\n') + '\n',
      });
    }
  };
  add('dict_words', ['word', 'docid', 'definition', 'phonetic', 'idm'], dataset.words);
  add('dict_terms', ['term', 'words'], dataset.terms.map((t) => ({ term: t.term, words: t.words.join(SEP) })));
  add('dict_guides', ['lang', 'n', 'first_key', 'first_docid', 'last_key'], dataset.guides);
  add('dict_wotd', ['n', 'word', 'docid'], dataset.wotd);
  add('phrase_categories', ['id', 'english', 'myanmar'], dataset.categories);
  add('phrases', ['id', 'category_id', 'english', 'myanmar'], dataset.sentences, 2);
  add('dict_meta', ['key', 'value'], Object.entries({ ...dataset.meta, generated_at: new Date().toISOString().slice(0, 10) }).map(([key, value]) => ({ key, value: String(value) })));
  return chunks;
}
