/**
 * Word sitemap chunk — /sitemap/<en|my>/<page> (served as application/xml; no .xml suffix, because a Pages Functions dynamic
 * route cannot mix a bracketed segment with a literal suffix in one filename). Each chunk covers up to 45,000 headwords (the
 * sitemap protocol allows 50,000 URLs), pulled from the API's bulk /api/sitemap-words endpoint. Referenced from /sitemap.xml.
 */
import { apiBase, notConfigured } from '../../_lib/config.js';

const SITEMAP_PAGE_SIZE = 45000;

function isoDate(v) {
  const d = v ? new Date(String(v).replace(' ', 'T') + (String(v).includes('Z') ? '' : 'Z')) : null;
  return d && !isNaN(d) ? d.toISOString().slice(0, 10) : undefined;
}

export async function onRequestGet(context) {
  const { params, request, env } = context;
  const base = apiBase(env);
  if (!base) return notConfigured();
  const lang = String(params.lang || '').toLowerCase();
  const pageNum = parseInt(String(params.page || '1'), 10);
  if ((lang !== 'en' && lang !== 'my') || !Number.isFinite(pageNum) || pageNum < 1) return new Response('Not found', { status: 404 });

  const offset = (pageNum - 1) * SITEMAP_PAGE_SIZE;
  let data;
  try {
    const res = await fetch(`${base}/api/sitemap-words?lang=${lang}&offset=${offset}&limit=${SITEMAP_PAGE_SIZE}`);
    if (!res.ok) throw new Error(`upstream ${res.status}`);
    data = await res.json();
  } catch (err) {
    return new Response(`Upstream error: ${err.message}`, { status: 502 });
  }

  const origin = new URL(request.url).origin;
  const urls = (data.words || []).map((w) => {
    const loc = `${origin}/word/${lang}/${encodeURIComponent(w.word)}`;
    const lastmod = isoDate(w.lastmod);
    return `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`;
  }).join('');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
  return new Response(xml, { headers: { 'Content-Type': 'application/xml;charset=UTF-8', 'Cache-Control': 'public, max-age=3600' } });
}
