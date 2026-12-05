import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../src/worker.js';
import { createDb } from './helpers/d1.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const site = path.join(root, 'dictionary');
const read = (p) => fs.readFileSync(path.join(site, p), 'utf8');
const pages = fs.readdirSync(site).filter((f) => f.endsWith('.html'));

const fn = async (p) => import(new URL(`file:///${path.join(root, 'functions', p).replace(/\\/g, '/')}`));
const wordFn = await fn('word/[lang]/[term].js');
const browseFn = await fn('browse/[lang].js');
const browsePageFn = await fn('browse/[lang]/[page].js');
const sitemapIndex = await fn('sitemap.xml.js');
const sitemapPages = await fn('sitemap-pages.xml.js');
const sitemapChunk = await fn('sitemap/[lang]/[page].js');
const wordLib = await fn('_lib/word.js');

// ── the Pages Functions are run against the real API Worker and the real seeded database ──
const api = { DB: createDb(), TURNSTILE_SECRET: 's', RATE_LIMIT_SALT: 't' };
const realFetch = globalThis.fetch;
let apiMode = 'ok';                                                    // 'ok' | 'down' | 'error'
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://api.test/')) {
    if (apiMode === 'down') throw new TypeError('network down');
    if (apiMode === 'error') return new Response('boom', { status: 502 });
    return worker.fetch(new Request(url, init), api);
  }
  return realFetch(input, init);
};
test.after(() => { globalThis.fetch = realFetch; });

const assets = {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    const full = path.join(site, file);
    if (!full.startsWith(site) || !fs.existsSync(full)) return new Response('missing', { status: 404 });
    return new Response(fs.readFileSync(full, 'utf8'), { status: 200, headers: { 'Content-Type': 'text/html' } });
  },
};
const ctx = (url, params = {}, env = { API_BASE: 'https://api.test', ASSETS: assets }) => ({ request: new Request(url), params, env, waitUntil() {} });

// ───────────────────────────── the static pages ─────────────────────────────

test('every page is a complete HTML document with its own title and description', () => {
  assert.deepEqual(pages.sort(), ['404.html', 'about.html', 'feedback.html', 'index.html', 'links-disclaimer.html', 'phrasebook.html', 'privacy.html', 'terms.html']);
  const titles = new Set();
  for (const p of pages) {
    const html = read(p);
    assert.match(html, /^<!DOCTYPE html>/i, p);
    assert.match(html, /<html lang="en"/, p);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1\.0">/, p);
    const title = /<title>([^<]+)<\/title>/.exec(html);
    const desc = /<meta name="description" content="([^"]+)">/.exec(html);
    assert.ok(title && desc, `${p} needs a title and a description`);
    assert.ok(!titles.has(title[1]), `${p}: duplicate title`);
    titles.add(title[1]);
    assert.ok((html.match(/<h1[\s>]/g) || []).length === 1, `${p} must have exactly one h1`);
    assert.ok(!/Haolei|Mara\b|marareih|mrh/i.test(html), `${p} still mentions the Mara dictionary`);
  }
});

test('every local link and script of every page points at something that exists', () => {
  const routes = [/^\/$/, /^\/browse\/(en|my)$/, /^\/word\/(en|my)\//, /^\/#alphabet-browser$/, /^#/];
  for (const p of pages) {
    const html = read(p);
    for (const m of html.matchAll(/(?:href|src)="([^"#][^"]*|#[^"]*)"/g)) {
      const ref = m[1];
      if (/^(https?:|mailto:|data:)/.test(ref)) continue;
      if (routes.some((r) => r.test(ref))) continue;
      assert.ok(fs.existsSync(path.join(site, ref.replace(/^\//, '').split('#')[0])), `${p}: ${ref} does not exist`);
    }
  }
});

test('the navigation, the footer and the phone bar are the same on every page', () => {
  const strip = (s) => s.replace(/topnav-link active/g, 'topnav-link').replace(/ aria-current="page"/g, '').replace(/\s+/g, ' ');
  const part = (html, open, close) => strip(html.slice(html.indexOf(open), html.indexOf(close, html.indexOf(open)) + close.length));
  const ref = read('about.html');
  for (const p of pages) {
    const html = read(p);
    assert.equal(part(html, '<nav class="topnav"', '</nav>'), part(ref, '<nav class="topnav"', '</nav>'), `${p}: top navigation differs`);
    assert.equal(part(html, '<nav class="bottomnav"', '</nav>'), part(ref, '<nav class="bottomnav"', '</nav>'), `${p}: phone navigation differs`);
    const foot = (h) => part(h, '<footer', '</footer>').replace(/<li><a href="#" id="footer-suggest-link">Suggest a Word<\/a><\/li>/, '').replace(/\s+/g, ' ');
    assert.equal(foot(html), foot(ref), `${p}: footer differs`);
    assert.match(html, /<script src="\/chrome\.js"><\/script>/, `${p}: chrome.js missing`);
  }
});

test('the head of every page applies the saved look with the same storage keys as chrome.js', () => {
  const chrome = read('chrome.js');
  const modeKey = /MODE_KEY = '([^']+)'/.exec(chrome)[1];
  const colorKey = /COLOR_KEY = '([^']+)'/.exec(chrome)[1];
  for (const p of pages) {
    const html = read(p);
    assert.ok(html.includes(`'${modeKey}'`) && html.includes(`'${colorKey}'`), p);
  }
});

test('the scripts parse, and every element script.js looks up exists in index.html', () => {
  for (const f of ['script.js', 'chrome.js', 'config.js', 'phrasebook.js']) assert.doesNotThrow(() => new Function(read(f)), f);
  const index = read('index.html');
  const created = new Set(['detail-back']);                               // elements script.js draws itself
  const ids = new Set([...read('script.js').matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]).filter((id) => !created.has(id)));
  assert.ok(ids.size > 15);
  for (const id of ids) assert.ok(index.includes(`id="${id}"`), `index.html has no #${id}`);
  for (const id of ['theme-picker-panel', 'theme-picker-btn', 'bottomnav-look']) assert.ok(read('chrome.js').includes(`'${id}'`) && index.includes(`id="${id}"`));
});

test('every class the scripts and the server render is styled', () => {
  const css = read('style.css');
  const defined = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
  // hooks that only scripts look for (no style of their own)
  const hooks = new Set(['dict-word-link', 'dict-entry-clickable', 'dict-header-left', 'sr-only', 'browse-page', 'notfound', 'bottomnav-label', 'dict-english-link', 'phrasebook-page', 'phrase-list']);
  const sources = { 'script.js': read('script.js'), 'functions/_lib/word.js': fs.readFileSync(path.join(root, 'functions/_lib/word.js'), 'utf8'),
    'functions/_lib/browse.js': fs.readFileSync(path.join(root, 'functions/_lib/browse.js'), 'utf8'), 'index.html': read('index.html'), 'about.html': read('about.html'), '404.html': read('404.html'),
    'phrasebook.html': read('phrasebook.html'), 'phrasebook.js': read('phrasebook.js') };
  const missing = [];
  for (const [name, src] of Object.entries(sources)) {
    for (const m of src.matchAll(/class="([^"$]+)"/g)) {
      for (const c of m[1].split(/\s+/).filter(Boolean)) if (!defined.has(c) && !hooks.has(c)) missing.push(`${name}: .${c}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});

// ───────────────────────────── title: server and browser say the same ─────────────────────────────

test('the browser builds the same page title as the server, for both directions', () => {
  const src = read('script.js');
  const body = /  function _wordPageTitle\([\s\S]*?\n  }\n/.exec(src)[0];
  const Config = { SITE_NAME: wordLib.SITE_NAME };
  const clientTitle = new Function('Config', `${body}; return _wordPageTitle;`)(Config);
  const cases = [
    [[{ word: 'water', segments: [{ headline: 'ရေ' }, { headline: 'အပင်ရေလောင်း' }] }], 'en', 'water'],
    [[{ word: 'AIDS', segments: [{ headline: 'ရောဂါ' }] }, { word: 'aids', segments: [{ headline: 'ရောဂါ' }, { headline: 'ကူညီသည်' }] }], 'en', 'AIDS'],
    [[{ term: 'ရေ', words: ['water', 'aqua', 'scum'] }], 'my', 'ရေ'],
    [[{ word: 'mystery', segments: [] }], 'en', 'mystery'],
  ];
  for (const [results, lang, word] of cases) {
    assert.equal(clientTitle(results, lang, word), wordLib.buildTitle(word, lang, wordLib.translationsOf(results, lang)), `${lang} ${word}`);
  }
});

// ───────────────────────────── the word page (Pages Function) ─────────────────────────────

test('word page: pre-rendered answer, title, canonical, JSON-LD', async () => {
  const res = await wordFn.onRequestGet(ctx('https://site.test/word/en/water', { lang: 'en', term: 'water' }));
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<title>water in Myanmar: ရေ \| MyanDict English–Myanmar Dictionary<\/title>/);
  assert.match(html, /<meta name="description" content="water in Myanmar: ရေ\. Pronounced \/ˈwɔːtər\/\. Myanmar meaning/);
  assert.match(html, /<link rel="canonical" href="https:\/\/site\.test\/word\/en\/water">/);
  assert.match(html, /<h1 class="dict-word dict-word-lg" lang="en">water<\/h1>/);
  assert.match(html, /<div class="dict-translation" lang="my">ရေ<\/div>/);
  assert.match(html, /<h2 class="dict-pos-heading">noun<\/h2>/);
  assert.match(html, /<span lang="en">\/ˈwɔːtər\/<\/span>/);
  assert.match(html, /<div id="results-count" class="results-meta">Definition of “water”<\/div>/);
  assert.match(html, /id="search-input"[^>]*value="water">/);
  const ld = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
  assert.deepEqual(ld.map((b) => b['@type']), ['DefinedTerm', 'BreadcrumbList']);
  assert.equal(ld[0].inLanguage, 'en');
  assert.equal((html.match(/<h1[\s>]/g) || []).length, 1, 'the word is the one <h1> of its page');
});

test('word page: a Myanmar word, with its direction set', async () => {
  const term = 'ရေ';
  const res = await wordFn.onRequestGet(ctx(`https://site.test/word/my/${encodeURIComponent(term)}`, { lang: 'my', term: encodeURIComponent(term) }));
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<title>ရေ in English: water, zawgyi test \| /);
  assert.match(html, /<a class="dict-english-link" href="\/word\/en\/water">water<\/a>/);
  assert.match(html, /<h1 class="dict-word dict-word-lg" lang="my">ရေ<\/h1>/);
  assert.match(html, /class="lang-btn active" data-lang="my" aria-pressed="true"/);
  assert.match(html, /class="lang-btn" data-lang="en" aria-pressed="false"/);
  assert.match(html, /id="lang-label">Myanmar — English</);
});

test('word page: phrases, several senses, several parts of speech', async () => {
  const phrase = await (await wordFn.onRequestGet(ctx('https://site.test/word/en/good%20morning', { lang: 'en', term: 'good%20morning' }))).text();
  assert.match(phrase, /good morning in Myanmar: မင်္ဂလာနံနက်ခင်းပါ/);
  const rice = await (await wordFn.onRequestGet(ctx('https://site.test/word/en/rice', { lang: 'en', term: 'rice' }))).text();
  assert.match(rice, /<div class="dict-translation" lang="my">ဆန်<\/div>/);
  assert.match(rice, /<div class="dict-definition" lang="my">ဆန်။ ထမင်း။<\/div>/);        // the whole Myanmar text, as it says more than the headline
  const work = await (await wordFn.onRequestGet(ctx('https://site.test/word/en/work', { lang: 'en', term: 'work' }))).text();
  assert.ok(work.indexOf('>noun<') < work.indexOf('>verb<'));
});

test('word page: letter case is one address (301), unknown words are 404 + noindex, a broken API is 503', async () => {
  const redirect = await wordFn.onRequestGet(ctx('https://site.test/word/en/Water', { lang: 'en', term: 'Water' }));
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get('Location'), 'https://site.test/word/en/water');

  const missing = await wordFn.onRequestGet(ctx('https://site.test/word/en/zzzz', { lang: 'en', term: 'zzzz' }));
  assert.equal(missing.status, 404);
  const html = await missing.text();
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.ok(!html.includes('rel="canonical"'));

  assert.equal((await wordFn.onRequestGet(ctx('https://site.test/word/fr/x', { lang: 'fr', term: 'x' }))).status, 404);
  assert.equal((await wordFn.onRequestGet(ctx('https://site.test/word/en/', { lang: 'en', term: '' }))).status, 404);

  apiMode = 'down';
  assert.equal((await wordFn.onRequestGet(ctx('https://site.test/word/en/water', { lang: 'en', term: 'water' }))).status, 503);
  apiMode = 'error';
  const err = await wordFn.onRequestGet(ctx('https://site.test/word/en/water', { lang: 'en', term: 'water' }));
  assert.equal(err.status, 503);
  assert.equal(err.headers.get('Retry-After'), '300');
  apiMode = 'ok';

  const noBase = await wordFn.onRequestGet(ctx('https://site.test/word/en/water', { lang: 'en', term: 'water' }, { ASSETS: assets }));
  assert.equal(noBase.status, 500);
});

test('word page: a word with "$&" in it is shown as typed, not as a regex replacement', async () => {
  const html = await (await wordFn.onRequestGet(ctx('https://site.test/word/en/$&', { lang: 'en', term: '%24%26' }))).text();
  assert.match(html, /value="\$&amp;"/);
  assert.ok(!html.includes('<div id="results-container" class="results-area"></div>'));
});

// ───────────────────────────── browse pages and sitemaps ─────────────────────────────

test('browse index and pages: real links, neighbours, shell cleaned up', async () => {
  const index = await browseFn.onRequestGet(ctx('https://site.test/browse/en', { lang: 'en' }));
  assert.equal(index.status, 200);
  const ih = await index.text();
  assert.match(ih, /<h1 class="about-heading">English words, A–Z<\/h1>/);
  assert.match(ih, /<a href="\/browse\/en\/1">/);
  assert.ok(!ih.includes('Load stats from the API') && !ih.includes('config.js'));
  assert.ok(!ih.includes('topnav-link active'));
  assert.match(ih, /<link rel="canonical" href="https:\/\/site\.test\/browse\/en">/);

  const page = await browsePageFn.onRequestGet(ctx('https://site.test/browse/en/1', { lang: 'en', page: '1' }));
  assert.equal(page.status, 200);
  const ph = await page.text();
  assert.match(ph, /<a href="\/word\/en\/air[a-z]*">/);
  assert.match(ph, /<a href="\/browse\/en">All pages<\/a>/);

  const my = await (await browsePageFn.onRequestGet(ctx('https://site.test/browse/my/1', { lang: 'my', page: '1' }))).text();
  assert.match(my, /<a href="\/word\/my\/%E1%80[^"]+" lang="my">/);

  assert.equal((await browsePageFn.onRequestGet(ctx('https://site.test/browse/en/99', { lang: 'en', page: '99' }))).status, 404);
  assert.equal((await browsePageFn.onRequestGet(ctx('https://site.test/browse/en/0', { lang: 'en', page: '0' }))).status, 404);
  assert.equal((await browseFn.onRequestGet(ctx('https://site.test/browse/xx', { lang: 'xx' }))).status, 404);
  apiMode = 'down';
  assert.equal((await browseFn.onRequestGet(ctx('https://site.test/browse/en', { lang: 'en' }))).status, 503);
  apiMode = 'ok';
});

test('sitemaps: index, static pages and word chunks', async () => {
  const idx = await (await sitemapIndex.onRequestGet(ctx('https://site.test/sitemap.xml'))).text();
  assert.match(idx, /<loc>https:\/\/site\.test\/sitemap-pages\.xml<\/loc>/);
  assert.match(idx, /<loc>https:\/\/site\.test\/sitemap\/en\/1<\/loc>/);
  assert.match(idx, /<loc>https:\/\/site\.test\/sitemap\/my\/1<\/loc>/);

  const pagesXml = await (await sitemapPages.onRequestGet(ctx('https://site.test/sitemap-pages.xml'))).text();
  for (const p of pages.filter((f) => f !== '404.html' && f !== 'index.html')) {
    const clean = `/${p.replace(/\.html$/, '')}`;                      // Pages serves about.html at /about
    assert.ok(pagesXml.includes(`<loc>https://site.test${clean}</loc>`), `${p} is missing from the sitemap`);
  }
  assert.ok(pagesXml.includes('/browse/en') && pagesXml.includes('/browse/my'));

  const chunk = await (await sitemapChunk.onRequestGet(ctx('https://site.test/sitemap/my/1', { lang: 'my', page: '1' }))).text();
  assert.match(chunk, /<loc>https:\/\/site\.test\/word\/my\/%E1%80/);
  assert.equal((await sitemapChunk.onRequestGet(ctx('https://site.test/sitemap/xx/1', { lang: 'xx', page: '1' }))).status, 404);
  assert.equal((await sitemapChunk.onRequestGet(ctx('https://site.test/sitemap/en/0', { lang: 'en', page: '0' }))).status, 404);
});

// ───────────────────────────── readability ─────────────────────────────

function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('WCAG AA (4.5:1): text, links and buttons are readable in every theme and mode', () => {
  const css = read('style.css');
  const themes = [...css.matchAll(/\[data-color-theme="(\w+)"\]\[data-theme="(\w+)"\]\s*\{([^}]*)\}/g)];
  assert.equal(themes.length, 12, '6 themes x light/dark');
  for (const [, name, mode, body] of themes) {
    const v = Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]));
    const check = (fg, bg, what) => assert.ok(contrast(v[fg], v[bg]) >= 4.5, `${name}/${mode}: ${what} (${fg} on ${bg}) is ${contrast(v[fg], v[bg]).toFixed(2)}:1`);
    check('text', 'bg', 'text on the page');
    check('text', 'surface', 'text on a card');
    check('text-2', 'bg', 'secondary text on the page');
    check('text-2', 'surface', 'secondary text on a card');
    check('accent', 'bg', 'links and translations on the page');
    check('accent', 'surface', 'links and translations on a card');
    check('on-accent', 'accent', 'button label');
    check('on-accent-container', 'accent-container', 'chip label');
    check('on-gold-container', 'gold-container', 'part-of-speech label');
    check('gold', 'bg', 'gold text on the page');
    check('error', 'bg', 'error text on the page');
  }
});
