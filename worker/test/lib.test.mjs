import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseLang, normalizeText, escapeLike, ftsPrefixQuery, levenshtein, nearestWords, posRank,
  pickDailyIndex, dayNumber, secondsUntilNextDay, validateSuggestion, validateFeedback, sha256Hex,
} from '../src/lib.mjs';

test('parseLang accepts only en and my (default en)', () => {
  assert.equal(parseLang('en'), 'en');
  assert.equal(parseLang(' MY '), 'my');
  assert.equal(parseLang(null), 'en');
  assert.equal(parseLang(undefined), 'en');
  assert.equal(parseLang('mrh'), null);
  assert.equal(parseLang(''), null);
});

test('normalizeText removes zero-width characters, collapses spaces and applies NFC', () => {
  assert.equal(normalizeText('  ရေ\u200B  နွေး\u200D '), 'ရေ နွေး');
  assert.equal(normalizeText('\uFEFFwater'), 'water');
  assert.equal(normalizeText('e\u0301'), '\u00e9');            // NFC
  assert.equal(normalizeText(null), '');
});

test('escapeLike escapes the LIKE wildcards and the escape character', () => {
  assert.equal(escapeLike('50%_off!'), '50!%!_off!!');
});

test('ftsPrefixQuery quotes every term, so operators and quotes in the input are harmless', () => {
  assert.equal(ftsPrefixQuery('go out'), 'headword:"go"* headword:"out"*');
  assert.equal(ftsPrefixQuery('NOT AND'), 'headword:"NOT"* headword:"AND"*');
  assert.equal(ftsPrefixQuery('say "hi" *'), 'headword:"say"* headword:"hi"*');
  assert.equal(ftsPrefixQuery('***'), '');
});

test('levenshtein counts code points, so a Burmese syllable is not several edits', () => {
  assert.equal(levenshtein('water', 'watr'), 1);
  assert.equal(levenshtein('', 'abc'), 3);
  assert.equal(levenshtein('ရေ', 'ရေ'), 0);
  assert.equal(levenshtein('ကျောင်း', 'ကျောင်'), 1);
});

test('nearestWords: closest first, ties alphabetical, the word itself excluded', () => {
  const words = ['water', 'waiter', 'wafer', 'later', 'xylophone', 'watt'];
  // 'later' and 'wafer' are both two edits away: the tie is broken alphabetically
  assert.deepEqual(nearestWords('watr', words, 3), ['water', 'watt', 'later']);
  assert.deepEqual(nearestWords('water', ['water', 'waters'], 3), ['waters']);
});

test('posRank orders common parts of speech and puts unknown ones last', () => {
  assert.ok(posRank('noun') < posRank('verb'));
  assert.ok(posRank('verb') < posRank('adjective'));
  assert.ok(posRank('particle') > posRank('number'));
});

test('the word of the day is a pure function of the date and the count', () => {
  const day = dayNumber(new Date('2026-12-05T10:00:00Z'));
  assert.equal(dayNumber(new Date('2026-12-05T23:59:59Z')), day);
  assert.equal(dayNumber(new Date('2026-12-06T00:00:00Z')), day + 1);
  assert.equal(pickDailyIndex(day, 184), pickDailyIndex(day, 184));
  assert.equal(pickDailyIndex(day, 0), -1);
  const seen = new Set();
  for (let d = day; d < day + 60; d++) {
    const i = pickDailyIndex(d, 184);
    assert.ok(i >= 0 && i < 184);
    seen.add(i);
  }
  assert.ok(seen.size > 50, 'consecutive days should not repeat words');
  assert.ok(secondsUntilNextDay(new Date('2026-12-05T23:59:00Z')) <= 60 + 1);
});

test('validateSuggestion', () => {
  const ok = validateSuggestion({ source_word: ' water ', source_lang: 'en', suggested_definition: 'ရေ', submitter_email: 'a@b.co' });
  assert.equal(ok.value.source_word, 'water');
  assert.equal(ok.value.english_word, null);
  assert.ok(validateSuggestion({ source_word: 'x', source_lang: 'mrh', suggested_definition: 'y' }).error);
  assert.ok(validateSuggestion({ source_word: 'x', suggested_definition: 'y' }).error);
  assert.ok(validateSuggestion({ source_word: '', source_lang: 'en', suggested_definition: 'y' }).error);
  assert.ok(validateSuggestion({ source_word: 'x', source_lang: 'en', suggested_definition: '' }).error);
  assert.ok(validateSuggestion({ source_word: 'x', source_lang: 'en', suggested_definition: 'y', submitter_email: 'nope' }).error);
  assert.ok(validateSuggestion(null).error);
  const long = validateSuggestion({ source_word: 'x'.repeat(500), source_lang: 'en', suggested_definition: 'y' });
  assert.equal(long.value.source_word.length, 120);
});

test('validateFeedback', () => {
  assert.ok(validateFeedback({ subject: 's', message: 'm' }).value);
  assert.ok(validateFeedback({ subject: '', message: 'm' }).error);
  assert.ok(validateFeedback({ subject: 's', message: 'm', reply_requested: true }).error);
  assert.ok(validateFeedback({ subject: 's', message: 'm', reply_requested: true, email: 'a@b.co' }).value);
  assert.ok(validateFeedback({ subject: 's', message: 'm', email: 'bad' }).error);
});

test('sha256Hex', async () => {
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
