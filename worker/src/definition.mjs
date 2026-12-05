// Reading the dictionary's definition text.
//
// In the source dictionary a word's whole entry is ONE Myanmar text with part-of-speech tags in it:
//     (n) ရေ။(ပင်လယ်၊မြစ်)ရေပြင်။ရေထု။ (v) အပင်ရေလောင်း
//     (v) ပြေး (n) ပြေးခြင်း (v[pp]) ပြေးခဲ့
//     [n(infml )]လာဘ်။ တံစိုး လက်ဆောင်။
// This module turns such a text into segments (one per part of speech), and into the short Myanmar terms (glosses) a Myanmar
// word can be looked up by. It is pure: no database, no network. The importer uses glossTerms() once, when the data is loaded;
// the API uses parseDefinition() every time a word is shown, so nothing about the tags has to be stored.

const BASE = '(?:n|v|vi|vt|v\\.t|v\\.i|adj|adv|prep|pron|conj|det|interj|abbr|idm|phrv|pref|prefix|suff|suffix|comb form|phrase|num|art|aux|modal)';
// "(n)", "(n[pl])", "(v.t)", "(Adj[sup])", "[n]", "[n(infml )]"
const TAG = new RegExp(`[(\\[]\\s*(${BASE})\\s*(?:\\[\\s*([a-z]+)\\s*\\])?\\s*(?:\\([^)\\]]*\\))?\\s*[)\\]]`, 'gi');

const POS = {
  n: 'noun', v: 'verb', vi: 'verb', vt: 'verb', 'v.t': 'verb', 'v.i': 'verb', adj: 'adjective', adv: 'adverb', prep: 'preposition',
  pron: 'pronoun', conj: 'conjunction', det: 'determiner', interj: 'interjection', abbr: 'abbreviation', idm: 'idiom',
  phrv: 'phrasal verb', pref: 'prefix', prefix: 'prefix', suff: 'suffix', suffix: 'suffix', 'comb form': 'combining form',
  phrase: 'phrase', num: 'number', art: 'article', aux: 'auxiliary verb', modal: 'modal verb',
};
// "v[pt]": a form of the word rather than a meaning of it
const FORM = {
  pl: 'plural', pt: 'past tense', pp: 'past participle', ing: 'present participle', sg: 'third person singular',
  sup: 'superlative', com: 'comparative',
};
const TRANSITIVITY = { vi: 'intransitive', 'v.i': 'intransitive', vt: 'transitive', 'v.t': 'transitive' };

const MYANMAR = /[က-႟ꩠ-ꩿꧠ-꧿]/;
const ONLY_MYANMAR = /^[က-႟ꩠ-ꩿꧠ-꧿‌‍]+$/;
const hasMyanmar = (s) => MYANMAR.test(s);

function clipAtSpace(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const cut = chars.slice(0, max).join('');
  const at = cut.lastIndexOf(' ');
  return (at > max / 2 ? cut.slice(0, at) : cut).replace(/[\s၊။,;:.—-]+$/, '') + '…';
}

/** The ASCII notes in brackets inside a text ("(Brit )", "(medical)") are labels, not part of the meaning. */
function takeLabels(text) {
  const labels = [];
  const rest = text.replace(/\(\s*([A-Za-z][A-Za-z .,;/&'-]{0,28}?)\s*\)/g, (_, label) => {
    const l = label.trim().toLowerCase();
    if (l) labels.push(l);
    return ' ';
  });
  return { labels, rest };
}

/** The first short Myanmar meaning of a segment: what a result card shows in large type. */
export function headlineOf(text) {
  for (const part of String(text).split(/[၊။]/)) {
    const t = part.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (t && hasMyanmar(t)) return clipAtSpace(t, 60);
  }
  return clipAtSpace(String(text).replace(/\s+/g, ' ').trim(), 60);
}

/**
 * One segment per part of speech: { pos, form, transitivity, labels, text, headline }. A text without tags is one segment with
 * pos null. A segment with nothing left in it is dropped.
 */
export function parseDefinition(definition) {
  const text = String(definition == null ? '' : definition).replace(/\s+/g, ' ').trim();
  if (!text) return [];
  const marks = [...text.matchAll(TAG)].map((m) => ({
    at: m.index, end: m.index + m[0].length, base: m[1].toLowerCase(), form: m[2] ? m[2].toLowerCase() : null,
  }));
  const raw = [];
  if (!marks.length) raw.push({ base: null, form: null, body: text });
  else {
    if (marks[0].at > 0) raw.push({ base: null, form: null, body: text.slice(0, marks[0].at) });
    marks.forEach((m, i) => raw.push({ base: m.base, form: m.form, body: text.slice(m.end, i + 1 < marks.length ? marks[i + 1].at : text.length) }));
  }
  const out = [];
  for (const seg of raw) {
    const { labels, rest } = takeLabels(seg.body);
    const cleaned = rest.replace(/^[\s\]\[)]+/, '').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    out.push({
      pos: seg.base ? POS[seg.base] || null : null,
      form: seg.form ? FORM[seg.form] || null : null,
      transitivity: seg.base ? TRANSITIVITY[seg.base] || null : null,
      labels,
      text: cleaned,
      headline: headlineOf(cleaned),
    });
  }
  return out;
}

/** The part-of-speech names of a definition, in order, without repeats (for a result card's badges). */
export function partsOfSpeech(segments) {
  return [...new Set(segments.map((s) => s.pos).filter(Boolean))];
}

export const MAX_TERM_LENGTH = 24;

/**
 * The short Myanmar terms a Myanmar visitor can look this word up by: every piece of the definition between "။" / "၊" / spaces
 * that is entirely Myanmar text and 2–24 letters long. Bracketed notes and Latin text are not terms.
 */
export function glossTerms(definition) {
  const terms = new Set();
  for (const seg of parseDefinition(definition)) {
    const text = seg.text.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/[A-Za-z0-9_.:;,!?'"/\\-]+/g, ' ');
    for (const piece of text.split(/[၊။\s]+/)) {
      const t = piece.normalize('NFC').replace(/[​‌‍⁠﻿]/g, '');
      const n = Array.from(t).length;
      if (n >= 2 && n <= MAX_TERM_LENGTH && ONLY_MYANMAR.test(t)) terms.add(t);
    }
  }
  return [...terms];
}
