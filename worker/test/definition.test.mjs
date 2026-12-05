import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDefinition, glossTerms, headlineOf, partsOfSpeech } from '../src/definition.mjs';

test('a definition is one segment per part of speech', () => {
  const segs = parseDefinition('(n) ရေ။(ပင်လယ်၊မြစ်)ရေပြင်။ရေထု။ (v) အပင်ရေလောင်း');
  assert.deepEqual(segs.map((s) => s.pos), ['noun', 'verb']);
  assert.equal(segs[0].headline, 'ရေ');
  assert.equal(segs[0].text, 'ရေ။(ပင်လယ်၊မြစ်)ရေပြင်။ရေထု။');
  assert.equal(segs[1].headline, 'အပင်ရေလောင်း');
  assert.deepEqual(partsOfSpeech(segs), ['noun', 'verb']);
});

test('forms of a word (past participle, plural, ...) are marked as forms, not meanings', () => {
  const segs = parseDefinition('(v) ပြေး (n) ပြေးခြင်း (v[pp]) ပြေးခဲ့');
  assert.deepEqual(segs.map((s) => [s.pos, s.form]), [['verb', null], ['noun', null], ['verb', 'past participle']]);
  const aids = parseDefinition('(n[pl]) အကူအညီများ။ (v[sg]) ကူညီသည်။');
  assert.deepEqual(aids.map((s) => s.form), ['plural', 'third person singular']);
  assert.equal(parseDefinition('(Adj[sup]) အကောင်းဆုံး')[0].form, 'superlative');
});

test('transitivity, bracket-style tags and labels', () => {
  assert.equal(parseDefinition('(vi) သွားသည်။')[0].transitivity, 'intransitive');
  assert.equal(parseDefinition('(v.t) ယူသည်။')[0].transitivity, 'transitive');
  const informal = parseDefinition('[n(infml )]လာဘ်။ တံစိုး လက်ဆောင်။');
  assert.equal(informal[0].pos, 'noun');
  assert.equal(informal[0].headline, 'လာဘ်');
  const labelled = parseDefinition('(abbr) (medical) Acquired Immune Deficiency Syndrome. ကိုယ်ခံအားကျ ကူးစက်ရောဂါ။');
  assert.deepEqual(labelled[0].labels, ['medical']);
  assert.ok(!labelled[0].text.includes('(medical)'));
});

test('a definition without tags is one segment with no part of speech; an empty one has no segments', () => {
  const segs = parseDefinition('ကောင်းပြီး။');
  assert.equal(segs.length, 1);
  assert.equal(segs[0].pos, null);
  assert.deepEqual(parseDefinition(''), []);
  assert.deepEqual(parseDefinition(null), []);
  assert.deepEqual(parseDefinition('(n)'), []);
});

test('the headline is the first short Myanmar meaning; a long one is cut at a space', () => {
  assert.equal(headlineOf('တစ်ခု၊ တစ်ကောင်၊ တစ်ယောက်။'), 'တစ်ခု');
  assert.equal(headlineOf('(Brit) ပထမ အင်္ဂလိပ်အက္ခရာ။'), 'ပထမ အင်္ဂလိပ်အက္ခရာ');
  assert.equal(headlineOf('Analog to Digital Converter'), 'Analog to Digital Converter');
  const long = headlineOf('စိတ် '.repeat(60));
  assert.ok(Array.from(long).length <= 61 && long.endsWith('…'));
});

test('glossTerms: the pieces a Myanmar visitor can look the word up by', () => {
  assert.deepEqual(glossTerms('(n) ရေ။(ပင်လယ်၊မြစ်)ရေပြင်။ရေထု။ (v) အပင်ရေလောင်း'), ['ရေ', 'ရေပြင်', 'ရေထု', 'အပင်ရေလောင်း']);
  assert.deepEqual(glossTerms('(n) တစ်ခု၊ တစ်ကောင်။ I am a student။ x'), ['တစ်ခု', 'တစ်ကောင်']);     // Latin text is not a term
  assert.deepEqual(glossTerms('(abbr) Analog to Digital Converter'), []);
  assert.deepEqual(glossTerms('(n) က'), []);                                                          // one letter is too short
  assert.deepEqual(glossTerms(`(n) ${'က'.repeat(40)}`), []);                                           // 40 letters is a sentence, not a term
  assert.deepEqual(glossTerms('(n) ရေ​။ ရေ'), ['ရေ']);                                            // no zero-width spaces, no repeats
});
