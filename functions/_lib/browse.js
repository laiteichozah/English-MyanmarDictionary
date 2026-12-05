/**
 * Shared code of the A–Z browse pages: /browse/<en|my> (the index) and /browse/<en|my>/<n> (200 words a page).
 *
 * Why they exist. A search engine finds a page by following links. The home page is a search app whose word lists are drawn by
 * JavaScript, so without these pages the only way to a word page would be the sitemap, which is a hint, not a path. These pages
 * are plain HTML with real <a href> links: every page of the site links to the two indexes (footer), an index links to every
 * page of its language, a page links to its 200 words and to its neighbours. Home -> index -> page -> word is three clicks, so a
 * crawler (or a visitor without JavaScript) can reach every word.
 *
 * Load. The list of headwords comes from the API's bulk /api/sitemap-words endpoint, so it is fetched ONCE a day per language and
 * kept in the edge cache as a compact text (one word a line). Every browse page is then a cache hit and a slice of that list.
 *
 * The pages are built on the About page (static navigation, footer and theme script, no search app), patched with exact string
 * replacements; test/website.test.mjs fails if about.html loses one of the anchors or the stylesheet one of the classes.
 */
import { apiBase, notConfigured } from './config.js';
import { SITE_NAME, escapeHtml, jsonForScript, clip } from './word.js';

export const PAGE_SIZE = 200;
const LISTING_LIMIT = 45000;        // the most /api/sitemap-words gives in one answer
const MAX_REQUESTS = 6;             // never loop for ever on a misbehaving upstream: 6 x 45,000 words
const CACHE_SECONDS = 86400;

export const LANGUAGES = {
  en: { name: 'English', other: 'Myanmar', plural: 'English words', otherLang: 'my' },
  my: { name: 'Myanmar', other: 'English', plural: 'Myanmar words', otherLang: 'en' },
};

const number = (n) => n.toLocaleString('en-US');

// ── the list of headwords ───────────────────────────────────────────────────────

async function fetchHeadwords(base, lang) {
  const words = [];
  let total = Infinity;
  for (let i = 0, offset = 0; offset < total && i < MAX_REQUESTS; i++, offset += LISTING_LIMIT) {
    const res = await fetch(`${base}/api/sitemap-words?lang=${lang}&offset=${offset}&limit=${LISTING_LIMIT}`);
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    const data = await res.json();
    total = Number(data.total) || 0;
    const batch = Array.isArray(data.words) ? data.words : [];
    for (const w of batch) {
      const word = w && typeof w.word === 'string' ? w.word.trim() : '';
      if (word && !word.includes('\n')) words.push(word);
    }
    if (!batch.length) break;
  }
  return words;
}

/**
 * Every approved headword of a language, in alphabetical order. Cached at the edge for a day (when the Cache API exists: it does
 * on the live site, not in the tests). Throws when the API cannot be reached and nothing is cached.
 */
export async function loadHeadwords(base, lang, origin, context) {
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const key = new Request(`${origin}/__cache/browse-${lang}.txt`);
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) { const text = await hit.text(); if (text) return text.split('\n'); }
    } catch (_) { /* a cache that does not answer is a cache miss */ }
  }
  const words = await fetchHeadwords(base, lang);
  if (cache && words.length) {
    const put = cache.put(key, new Response(words.join('\n'), { headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Cache-Control': `public, max-age=${CACHE_SECONDS}` } })).catch(() => {});
    if (context && typeof context.waitUntil === 'function') context.waitUntil(put);
  }
  return words;
}

// ── the About page as a shell ───────────────────────────────────────────────────

/** The static About page (navigation, footer, theme script), followed through the "/about.html -> /about" redirect Pages may answer with. */
async function loadShell(env, request) {
  const url = new URL('/about.html', request.url);
  let res = await env.ASSETS.fetch(new Request(url));
  const location = res.headers.get('Location');
  if (res.status >= 300 && res.status < 400 && location) res = await env.ASSETS.fetch(new Request(new URL(location, url)));
  if (!res.ok) throw new Error(`shell ${res.status}`);
  return res.text();
}

export function patchShell(shell, { title, description, canonical, jsonLd, main }) {
  let html = shell
    .replace('class="topnav-link active">About', 'class="topnav-link">About')                  // the About page marks itself as the current page
    .replace('<a href="/about.html" class="bottomnav-link" aria-current="page">', '<a href="/about.html" class="bottomnav-link">');
  // The About page's own scripts (its statistics) are not needed here.
  html = html.replace(/<script src="\/config\.js"><\/script>\s*/, '');
  html = html.replace(/<script>\s*\/\/ ── Load stats from the API ──[\s\S]*?<\/script>\s*/, '');
  // Function replacers: a headword with "$&" or "$1" in it must not be read as a replacement pattern.
  html = html.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`);
  html = html.replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${escapeHtml(description)}">`);
  const extras = [
    `<link rel="canonical" href="${canonical}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="${escapeHtml(SITE_NAME)}">`,
    `<meta property="og:title" content="${escapeHtml(title)}">`,
    `<meta property="og:description" content="${escapeHtml(description)}">`,
    `<meta property="og:url" content="${canonical}">`,
    `<script type="application/ld+json">${jsonForScript(jsonLd)}</script>`,
  ].join('\n  ');
  html = html.replace('</head>', () => `  ${extras}\n</head>`);
  return html.replace(/<main class="main">[\s\S]*?<\/main>/, () => `<main class="main"><div class="container">${main}</div></main>`);
}

function breadcrumbs(origin, trail) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: trail.map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: origin + path })),
  };
}

const htmlResponse = (html, status = 200) =>
  new Response(html, { status, headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'public, max-age=3600' } });

const unavailable = () =>
  new Response('The word list is temporarily unavailable. Please try again in a few minutes.', {
    status: 503, headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Retry-After': '600', 'Cache-Control': 'no-store' },
  });

// ── the two kinds of page ───────────────────────────────────────────────────────

/** /browse/<lang>: one link to every page, labelled with its first and last word, as the guide words of a printed dictionary. */
export async function renderIndex(lang, context) {
  const info = LANGUAGES[lang];
  if (!info) return new Response('Not found', { status: 404 });
  const { request, env } = context;
  const base = apiBase(env);
  if (!base) return notConfigured();
  const origin = new URL(request.url).origin;
  let words, shell;
  try { [words, shell] = await Promise.all([loadHeadwords(base, lang, origin, context), loadShell(env, request)]); } catch (_) { return unavailable(); }
  if (!words.length) return unavailable();

  const pages = Math.ceil(words.length / PAGE_SIZE);
  const rangeAttr = lang === 'my' ? ' lang="my"' : '';
  const links = [];
  for (let n = 1; n <= pages; n++) {
    const first = words[(n - 1) * PAGE_SIZE];
    const last = words[Math.min(n * PAGE_SIZE, words.length) - 1];
    links.push(`<li><a href="/browse/${lang}/${n}"${rangeAttr}>${escapeHtml(first)} – ${escapeHtml(last)}</a></li>`);
  }
  const other = LANGUAGES[info.otherLang];
  const title = `${info.plural} A–Z with ${info.other} translations | ${SITE_NAME}`;
  const description = clip(`Browse all ${number(words.length)} ${info.name} words in the English ⇄ Myanmar Dictionary, A to Z, and open any word for its ${info.other} translation, meaning and example sentences.`, 158);
  const main = `
      <article class="about-page browse-page">
        <nav class="browse-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <span aria-hidden="true">›</span> <span>${info.plural}</span></nav>
        <h1 class="about-heading">${info.plural}, A–Z</h1>
        <p class="about-lead">All ${number(words.length)} ${info.name} words of the English ⇄ Myanmar Dictionary in alphabetical order, ${PAGE_SIZE} to a page. Open a word for its ${info.other} translation, meaning and example sentences.</p>
        <p class="browse-switch">Looking for ${other.plural} instead? <a href="/browse/${info.otherLang}">Browse ${other.plural}, A–Z</a>.</p>
        <ol class="browse-ranges">${links.join('')}</ol>
      </article>`;
  return htmlResponse(patchShell(shell, {
    title, description, canonical: `${origin}/browse/${lang}`, main,
    jsonLd: breadcrumbs(origin, [['MyanDict', '/'], [info.plural, `/browse/${lang}`]]),
  }));
}

/** /browse/<lang>/<n>: PAGE_SIZE words, each a link to its word page, with the neighbouring pages. */
export async function renderPage(lang, rawPage, context) {
  const info = LANGUAGES[lang];
  if (!info || !/^[1-9]\d{0,5}$/.test(String(rawPage))) return new Response('Not found', { status: 404 });
  const n = Number(rawPage);
  const { request, env } = context;
  const base = apiBase(env);
  if (!base) return notConfigured();
  const origin = new URL(request.url).origin;
  let words, shell;
  try { [words, shell] = await Promise.all([loadHeadwords(base, lang, origin, context), loadShell(env, request)]); } catch (_) { return unavailable(); }
  if (!words.length) return unavailable();

  const pages = Math.ceil(words.length / PAGE_SIZE);
  if (n > pages) return new Response('Not found', { status: 404 });
  const from = (n - 1) * PAGE_SIZE;
  const slice = words.slice(from, from + PAGE_SIZE);
  const first = slice[0];
  const last = slice[slice.length - 1];
  const range = `${first} – ${last}`;
  const items = slice.map((w) => `<li><a href="/word/${lang}/${encodeURIComponent(w)}"${lang === 'my' ? ' lang="my"' : ''}>${escapeHtml(w)}</a></li>`);
  const pager = [
    n > 1 ? `<a rel="prev" href="/browse/${lang}/${n - 1}">← Previous</a>` : '',
    `<a href="/browse/${lang}">All pages</a>`,
    n < pages ? `<a rel="next" href="/browse/${lang}/${n + 1}">Next →</a>` : '',
  ].filter(Boolean).join(' ');

  const title = `${info.plural}: ${range} (page ${n} of ${pages}) | ${SITE_NAME}`;
  const description = clip(`${info.plural} from ${first} to ${last}, with ${info.other} translations: ${slice.slice(0, 8).join(', ')}…`, 158);
  const main = `
      <article class="about-page browse-page">
        <nav class="browse-crumbs" aria-label="Breadcrumb"><a href="/">Home</a> <span aria-hidden="true">›</span> <a href="/browse/${lang}">${info.plural}</a> <span aria-hidden="true">›</span> <span>Page ${n}</span></nav>
        <h1 class="about-heading">${info.plural}: ${escapeHtml(range)}</h1>
        <p class="about-lead">Words ${number(from + 1)}–${number(from + slice.length)} of ${number(words.length)} (page ${n} of ${pages}). Open a word for its ${info.other} translation, meaning and example sentences.</p>
        <ul class="browse-words">${items.join('')}</ul>
        <nav class="browse-pager" aria-label="Pages">${pager}</nav>
      </article>`;
  return htmlResponse(patchShell(shell, {
    title, description, canonical: `${origin}/browse/${lang}/${n}`, main,
    jsonLd: breadcrumbs(origin, [['MyanDict', '/'], [info.plural, `/browse/${lang}`], [`${info.plural}: ${range}`, `/browse/${lang}/${n}`]]),
  }));
}
