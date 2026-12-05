/**
 * English ⇄ Myanmar Dictionary — API Worker (Cloudflare Workers + D1).
 *
 * Public, read-only:
 *   GET  /api/search?q=&lang=en|my[&limit=]            results for a word typed so far
 *   GET  /api/suggest?q=&lang=                         autocomplete (8 headwords)
 *   GET  /api/nearest?q=&lang=[&limit=]                "did you mean": the closest headwords
 *   GET  /api/word?q=&lang=                            one word in full: IPA, a Myanmar meaning for each part of speech
 *   GET  /api/browse?letter=&lang=[&page=]             words starting with a letter, 30 a page
 *   GET  /api/list?lang=[&page=&span=]                 pages (200 words) of the A–Z lists; span up to 25 for the sitemap
 *   GET  /api/guides?lang=                             where every page of those lists starts and ends
 *   GET  /api/word-of-the-day                          the same word for everyone on the same UTC day
 *   GET  /api/stats                                    counts for the About page
 *   GET  /api/phrases/categories                       the phrasebook's categories
 *   GET  /api/phrases?category=                        the sentences of one category
 *   GET  /api/public-config                            the Turnstile site key
 *   GET  /api/health[?deep=1]                          liveness (deep: also asks the database)
 * Public, write (Turnstile-verified, rate-limited):
 *   POST /api/suggestions                              a visitor suggests a word or a correction
 *   POST /api/feedback                                 a visitor sends feedback
 *
 * `lang` is the language of the word being looked up: "en" = English → Myanmar, "my" = Myanmar → English.
 * See README.md for the response shapes.
 */

import {
  parseLang, normalizeText, validateSuggestion, validateFeedback, sha256Hex, secondsUntilNextDay,
} from './lib.mjs';
import * as db from './queries.mjs';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json;charset=UTF-8', 'X-Content-Type-Options': 'nosniff', ...CORS, ...extra },
  });
}
const fail = (message, status = 400, extra = {}) => json({ error: message }, status, extra);
const cache = (seconds) => ({ 'Cache-Control': `public, max-age=${seconds}` });

/** Reads and checks ?q= and ?lang=. Returns { query, lang } or a ready Response. */
function readWordParams(url, { maxLength = 100, required = true } = {}) {
  const lang = parseLang(url.searchParams.get('lang'));
  if (!lang) return fail('Invalid lang parameter. Use "en" or "my".');
  const query = normalizeText(url.searchParams.get('q'));
  if (!query) return required ? fail('Missing query. Use ?q=word') : { query: '', lang };
  if (Array.from(query).length > maxLength) return fail(`Query too long (max ${maxLength} characters)`);
  return { query, lang };
}
const isResponse = (v) => v instanceof Response;

function intParam(url, name, fallback, min, max) {
  const n = parseInt(url.searchParams.get(name) || '', 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

async function verifyTurnstile(token, secret, ip) {
  try {
    const form = new URLSearchParams({ secret, response: token });
    if (ip) form.set('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
    return res.ok && (await res.json()).success === true;
  } catch (_) {
    return false;
  }
}

/**
 * Shared steps of the two public POST endpoints: parse JSON, check the Turnstile token, then the rate limit.
 * Returns { body, ip } or a ready Response. The visitor's IP address is only ever stored as a salted hash.
 */
async function guardedPost(request, env, bucket, limit) {
  let body;
  try { body = await request.json(); } catch (_) { return fail('Invalid JSON body'); }
  const token = String((body && body.turnstile_token) || '').trim();
  if (!token) return fail('Please complete the verification challenge.');
  if (!env.TURNSTILE_SECRET) return fail('Verification is not configured on the server', 500);
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!(await verifyTurnstile(token, env.TURNSTILE_SECRET, ip))) return fail('Verification failed. Please try again.');
  const key = await sha256Hex(`${env.RATE_LIMIT_SALT || 'myandict'}:${ip || 'unknown'}`);
  const rl = await db.hitRateLimit(env.DB, key, bucket, limit, 3_600_000);
  if (!rl.ok) return fail('Too many submissions. Please try again later.', 429, { 'Retry-After': String(rl.retryAfter) });
  return { body, ip };
}

async function route(request, env, url) {
  const { pathname } = url;

  if (request.method === 'POST') {
    if (pathname === '/api/suggestions') {
      const guard = await guardedPost(request, env, 'suggestion', 5);
      if (isResponse(guard)) return guard;
      const checked = validateSuggestion(guard.body);
      if (checked.error) return fail(checked.error);
      const id = await db.addSuggestion(env.DB, checked.value);
      return json({ success: true, id, message: 'Suggestion submitted successfully' }, 201);
    }
    if (pathname === '/api/feedback') {
      const guard = await guardedPost(request, env, 'feedback', 5);
      if (isResponse(guard)) return guard;
      const checked = validateFeedback(guard.body);
      if (checked.error) return fail(checked.error);
      const id = await db.addFeedback(env.DB, checked.value, request.cf && request.cf.country);
      return json({ success: true, id }, 201);
    }
    return pathname.startsWith('/api/') ? fail('Not found', 404) : fail('Method not allowed', 405, { Allow: 'GET, HEAD' });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return fail('Method not allowed', 405, { Allow: 'GET, HEAD, POST' });

  switch (pathname) {
    case '/api/health': {
      const timestamp = new Date().toISOString();
      if (url.searchParams.get('deep') !== '1') return json({ status: 'ok', timestamp });
      try {
        await env.DB.prepare('SELECT 1 AS ok').first();
        return json({ status: 'ok', timestamp, database: 'ok' }, 200, { 'Cache-Control': 'no-store' });
      } catch (err) {
        console.error('[health] database check failed:', err && err.message);
        return json({ status: 'error', timestamp, database: 'error' }, 503, { 'Cache-Control': 'no-store' });
      }
    }

    case '/api/search': {
      const p = readWordParams(url);
      if (isResponse(p)) return p;
      const limit = intParam(url, 'limit', 30, 1, 100);
      const offset = intParam(url, 'offset', 0, 0, 10_000);
      const results = await db.search(env.DB, { ...p, limit, offset });
      return json({ query: p.query, lang: p.lang, count: results.length, results }, 200, cache(300));
    }

    case '/api/suggest': {
      const p = readWordParams(url, { required: false });
      if (isResponse(p)) return json({ suggestions: [] }, 200, cache(60));
      if (!p.query) return json({ suggestions: [] });
      return json({ suggestions: await db.suggest(env.DB, p) }, 200, cache(60));
    }

    case '/api/nearest': {
      const p = readWordParams(url, { required: false });
      if (isResponse(p)) return p;
      if (!p.query) return json({ query: '', lang: p.lang, nearest: [] });
      const nearest = await db.nearest(env.DB, { ...p, limit: intParam(url, 'limit', 3, 1, 10) });
      return json({ query: p.query, lang: p.lang, nearest }, 200, cache(60));
    }

    case '/api/word': {
      const p = readWordParams(url);
      if (isResponse(p)) return p;
      return json(await db.word(env.DB, p), 200, cache(60));
    }

    case '/api/browse': {
      const lang = parseLang(url.searchParams.get('lang'));
      if (!lang) return fail('Invalid lang parameter. Use "en" or "my".');
      const letter = normalizeText(url.searchParams.get('letter') || (lang === 'en' ? 'a' : 'က'));
      if (!letter || Array.from(letter).length > 3) return fail('Invalid letter');
      const page = intParam(url, 'page', 1, 1, 100_000);
      return json(await db.browse(env.DB, { letter, lang, page }), 200, cache(600));
    }

    case '/api/list': {
      const lang = parseLang(url.searchParams.get('lang'));
      if (!lang) return fail('Invalid lang parameter. Use "en" or "my".');
      const page = intParam(url, 'page', 1, 1, 100_000);
      const span = intParam(url, 'span', 1, 1, db.MAX_LIST_SPAN);
      return json(await db.list(env.DB, { lang, page, span }), 200, cache(3600));
    }

    case '/api/guides': {
      const lang = parseLang(url.searchParams.get('lang'));
      if (!lang) return fail('Invalid lang parameter. Use "en" or "my".');
      return json(await db.guides(env.DB, { lang }), 200, cache(3600));
    }

    case '/api/word-of-the-day': {
      const wotd = await db.wordOfTheDay(env.DB);
      if (!wotd) return fail('No word of the day yet', 404, { 'Cache-Control': 'no-store' });
      return json(wotd, 200, cache(Math.min(3600, secondsUntilNextDay())));
    }

    case '/api/stats':
      return json(await db.stats(env.DB), 200, cache(3600));

    case '/api/phrases/categories':
      return json({ categories: await db.phraseCategories(env.DB) }, 200, cache(3600));

    case '/api/phrases': {
      const category = parseInt(url.searchParams.get('category') || '', 10);
      if (!Number.isFinite(category)) return fail('Missing category. Use ?category=1');
      const found = await db.phrases(env.DB, { category });
      return found ? json(found, 200, cache(3600)) : fail('Unknown category', 404);
    }

    case '/api/public-config':
      return json({ turnstile_site_key: env.TURNSTILE_SITE_KEY || '' }, 200, cache(300));

    case '/':
    case '':
      return json({
        name: 'English ⇄ Myanmar Dictionary API',
        endpoints: ['/api/health', '/api/search?q=water&lang=en', '/api/word?q=water&lang=en', '/api/search?q=ရေ&lang=my', '/api/word-of-the-day', '/api/stats', '/api/phrases/categories'],
      });

    default:
      return fail('Not found', 404);
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      return await route(request, env, new URL(request.url));
    } catch (err) {
      // The cause goes to the log, never to the visitor.
      console.error('Worker error:', err && err.stack ? err.stack : err);
      return fail('Internal server error', 500);
    }
  },
};
