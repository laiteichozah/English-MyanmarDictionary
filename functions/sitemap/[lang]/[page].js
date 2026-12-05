/**
 * Word sitemap chunk — /sitemap/<en|my>/<page> (served as application/xml; no .xml suffix, because a Pages Functions dynamic
 * route cannot mix a bracketed segment with a literal suffix in one filename). Each chunk is 5,000 entries (the sitemap protocol
 * allows 50,000 URLs), read with ONE call: the API's /api/list returns 25 pages of 200 words at once. Referenced from /sitemap.xml.
 */
import { apiBase, notConfigured } from '../../_lib/config.js';

const SITEMAP_PAGE_SIZE = 5000;
const LIST_PAGE_SIZE = 200;                      // the API's page size (LIST_PAGE_SIZE)

export async function onRequestGet(context) {
  const { params, request, env } = context;
  const base = apiBase(env);
  if (!base) return notConfigured();
  const lang = String(params.lang || '').toLowerCase();
  const pageNum = parseInt(String(params.page || '1'), 10);
  if ((lang !== 'en' && lang !== 'my') || !Number.isFinite(pageNum) || pageNum < 1) return new Response('Not found', { status: 404 });

  const span = SITEMAP_PAGE_SIZE / LIST_PAGE_SIZE;
  const first = (pageNum - 1) * span + 1;
  let data;
  try {
    const res = await fetch(`${base}/api/list?lang=${lang}&page=${first}&span=${span}`);
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    data = await res.json();
  } catch (err) {
    return new Response(`Upstream error: ${err.message}`, { status: 502 });
  }
  if (!data.words || !data.words.length) return new Response('Not found', { status: 404 });

  const origin = new URL(request.url).origin;
  const urls = data.words.map((w) => `<url><loc>${origin}/word/${lang}/${encodeURIComponent(w)}</loc></url>`).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
  return new Response(xml, { headers: { 'Content-Type': 'application/xml;charset=UTF-8', 'Cache-Control': 'public, max-age=3600' } });
}
