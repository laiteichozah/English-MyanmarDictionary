/**
 * Sitemap of the static pages (home, lists, About, legal). The word pages are listed by /sitemap/<lang>/<page>; both are
 * referenced from the sitemap index at /sitemap.xml.
 */
// Cloudflare Pages serves about.html at /about (and redirects /about.html there), so the sitemap lists the final addresses.
const STATIC_PATHS = [
  { path: '/', priority: '1.0', changefreq: 'daily' },
  { path: '/about', priority: '0.6', changefreq: 'weekly' },
  { path: '/phrasebook', priority: '0.6', changefreq: 'weekly' },
  { path: '/browse/en', priority: '0.6', changefreq: 'weekly' },
  { path: '/browse/my', priority: '0.6', changefreq: 'weekly' },
  { path: '/feedback', priority: '0.4', changefreq: 'monthly' },
  { path: '/privacy', priority: '0.3', changefreq: 'yearly' },
  { path: '/terms', priority: '0.3', changefreq: 'yearly' },
  { path: '/links-disclaimer', priority: '0.3', changefreq: 'yearly' },
];

export async function onRequestGet(context) {
  const origin = new URL(context.request.url).origin;
  const urls = STATIC_PATHS.map((p) => `<url><loc>${origin}${p.path}</loc><changefreq>${p.changefreq}</changefreq><priority>${p.priority}</priority></url>`).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
  return new Response(xml, { headers: { 'Content-Type': 'application/xml;charset=UTF-8', 'Cache-Control': 'public, max-age=3600' } });
}
