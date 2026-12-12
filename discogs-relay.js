// NEHub Discogs relay — a Cloudflare Worker.
// It keeps your Discogs token secret and returns the vinyl versions of an album.
// Setup: paste this whole file into a new Worker, then add a secret named DISCOGS_TOKEN
// (Worker > Settings > Variables and Secrets > Add > Type: Secret).
// The app calls:  GET https://<your-worker>.workers.dev/variants?artist=...&title=...

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
};

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    if (url.pathname !== '/variants') return json({ error: 'not found' }, 404);
    if (!env.DISCOGS_TOKEN) return json({ error: 'DISCOGS_TOKEN secret is not set' }, 500);

    const artist = (url.searchParams.get('artist') || '').slice(0, 120);
    const title = (url.searchParams.get('title') || '').slice(0, 160);
    if (!title) return json({ error: 'title is required' }, 400);

    // Answers are cached for a day, so repeat lookups don't use up the Discogs limit.
    const cache = caches.default;
    const key = new Request(`https://nehub-cache/variants?a=${encodeURIComponent(artist.toLowerCase())}&t=${encodeURIComponent(title.toLowerCase())}`);
    const hit = await cache.match(key);
    if (hit) return hit;

    const dg = async (path) => {
      const r = await fetch('https://api.discogs.com' + path, {
        headers: { Authorization: 'Discogs token=' + env.DISCOGS_TOKEN, 'User-Agent': 'NEHubPrototype/0.1' },
      });
      if (!r.ok) throw new Error('Discogs ' + r.status);
      return r.json();
    };

    try {
      let versions = [];
      // 1) Find the album (the "master"), then list all its vinyl versions.
      const masters = await dg('/database/search?' + new URLSearchParams({ type: 'master', artist, release_title: title, per_page: '5' }));
      const master = (masters.results || [])[0];
      if (master) {
        for (let page = 1; page <= 3; page++) {
          const v = await dg(`/masters/${master.id}/versions?` + new URLSearchParams({ format: 'Vinyl', per_page: '100', page: String(page) }));
          versions = versions.concat((v.versions || []).map((x) => ({
            id: x.id, title: x.title, format: x.format || '', label: x.label || '', catno: x.catno || '',
            country: x.country || '', year: x.released || '', thumb: x.thumb || '',
          })));
          if (!v.pagination || page >= v.pagination.pages) break;
        }
      }
      // 2) No master (common for small releases): search vinyl releases directly.
      if (!versions.length) {
        const rel = await dg('/database/search?' + new URLSearchParams({ type: 'release', artist, release_title: title, format: 'Vinyl', per_page: '100' }));
        versions = (rel.results || []).map((x) => ({
          id: x.id, title: x.title, format: (x.format || []).join(', '), label: (x.label || [])[0] || '',
          catno: x.catno || '', country: x.country || '', year: x.year || '', thumb: x.thumb || '',
        }));
      }
      const res = json({ master: master ? master.id : null, versions }, 200, 86400);
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch (e) {
      return json({ error: String(e.message || e), versions: [] }, 502);
    }
  },
};

function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store' },
  });
}
