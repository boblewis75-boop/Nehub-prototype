// NEHub Discogs relay — a Cloudflare Worker.
// It keeps your Discogs token secret (the DISCOGS_TOKEN secret) and returns the vinyl versions of an album.
// Routes:
//   GET /health                          -> is the token set, and does Discogs accept it (never shows the token)
//   GET /master?artist=...&title=...     -> { master } : just the Discogs master id (1 Discogs call)
//   GET /variants?artist=...&title=...   -> { master, versions: [...] }  (add &master=ID to skip the search)
//   /auth/signup, /auth/login, /auth/logout, /me, /me/data -> NEHub accounts (see accounts.js)
//   GET /dg/<discogs path>?...           -> Discogs' own answer, sent with the shared token. Only read-only paths:
//        /masters/ID, /masters/ID/versions, /releases/ID, /database/search
// Answers are kept in Cloudflare's edge cache (shared by everyone using the app), so repeat lookups
// don't count against Discogs' 60 requests a minute.
// Discogs limits requests per IP, and Cloudflare Workers share IPs, so this relay retries politely on 429
// and remembers answers in memory for a while.

import { Accounts, isAccountRoute, handleAccounts } from './accounts.js';
export { Accounts };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
  'Content-Type': 'application/json; charset=utf-8',
};
const MEMO = new Map(); // per-instance memory cache: key -> { at, body }
const MEMO_MS = 6 * 60 * 60 * 1000;

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    if (isAccountRoute(url.pathname)) return handleAccounts(req, env, url, json);
    const token = (env.DISCOGS_TOKEN || '').trim();
    const dg = (path) => discogs(path, token);

    if (url.pathname === '/health') {
      const out = { keysSet: !!(env.DISCOGS_KEY && env.DISCOGS_SECRET), tokenSet: !!token, discogsStatus: null, tokenWorks: false };
      if (token) {
        try {
          const r = await fetch('https://api.discogs.com/oauth/identity', { headers: headers(token) });
          out.discogsStatus = r.status;
          out.tokenWorks = r.ok;
          out.rateLimitRemaining = r.headers.get('X-Discogs-Ratelimit-Remaining');
        } catch (e) { out.discogsStatus = 'unreachable'; }
      }
      return json(out);
    }
    // Discogs limits by IP, and Cloudflare's shared IPs are always used up, so the app asks Discogs straight
    // from each person's phone (their own 60 a minute) with NEHub's Discogs app keys. Only the NEHub site gets them.
    if (url.pathname === '/keys') {
      const origin = req.headers.get('Origin') || '';
      if (origin && !/^https:\/\/boblewis75-boop\.github\.io$/i.test(origin)) return json({ error: 'not allowed' }, 403);
      const key = (env.DISCOGS_KEY || '').trim(), secret = (env.DISCOGS_SECRET || '').trim();
      if (!key || !secret) return json({ error: 'DISCOGS_KEY and DISCOGS_SECRET are not set' }, 503);
      return json({ key, secret }, 200, 3600);
    }
    // Discogs photos with CORS headers, so the app can tell which photo shows a picture disc.
    if (url.pathname === '/img') {
      let u;
      try { u = new URL(url.searchParams.get('u') || ''); } catch (e) { return json({ error: 'bad url' }, 400); }
      if (u.protocol !== 'https:' || u.hostname !== 'i.discogs.com') return json({ error: 'not allowed' }, 403);
      const r = await fetch(u.toString(), { headers: { 'User-Agent': 'NEHubPrototype/0.4' }, cf: { cacheEverything: true, cacheTtl: 604800 } });
      if (!r.ok) return json({ error: 'image ' + r.status }, 502);
      return new Response(r.body, { headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': r.headers.get('Content-Type') || 'image/jpeg', 'Cache-Control': 'public, max-age=604800' } });
    }
    if (url.pathname.startsWith('/dg/')) return passThrough(url, token, req);
    if (url.pathname !== '/variants' && url.pathname !== '/master') return json({ error: 'not found' }, 404);
    if (!token) return json({ error: 'DISCOGS_TOKEN secret is not set', versions: [] }, 500);

    const artist = (url.searchParams.get('artist') || '').slice(0, 120);
    const title = (url.searchParams.get('title') || '').slice(0, 160);
    let master = (url.searchParams.get('master') || '').replace(/\D/g, '') || null;
    if (!title && !master) return json({ error: 'title is required' }, 400);

    const key = url.pathname + '|' + artist.toLowerCase() + '|' + title.toLowerCase() + '|' + (master || '');
    const memo = MEMO.get(key);
    if (memo && Date.now() - memo.at < MEMO_MS) return json(memo.body, 200, 86400);

    try {
      if (!master) {
        const found = await dg('/database/search?' + new URLSearchParams({ type: 'master', artist, release_title: title, per_page: '3' }));
        master = ((found.results || [])[0] || {}).id || null;
      }
      if (url.pathname === '/master') return remember(key, { master });

      let versions = [];
      if (master) {
        const v = await dg(`/masters/${master}/versions?` + new URLSearchParams({ format: 'Vinyl', per_page: '100' }));
        versions = (v.versions || []).map((x) => ({
          id: x.id, title: x.title, format: x.format || '', label: x.label || '', catno: x.catno || '',
          country: x.country || '', year: x.released || '', thumb: x.thumb || '',
        }));
      } else {
        const rel = await dg('/database/search?' + new URLSearchParams({ type: 'release', artist, release_title: title, format: 'Vinyl', per_page: '100' }));
        versions = (rel.results || []).map((x) => ({
          id: x.id, title: x.title, format: (x.format || []).join(', '), label: (x.label || [])[0] || '',
          catno: x.catno || '', country: x.country || '', year: x.year || '', thumb: x.thumb || '',
        }));
      }
      return remember(key, { master, versions });
    } catch (e) {
      return json({ error: String(e.message || e), master, versions: [] }, 502);
    }
  },
};

// Read-only Discogs paths the app may ask for, and how long (seconds) to keep each answer.
const ALLOWED = [
  [/^\/masters\/\d+\/versions$/, 24 * 3600],
  [/^\/masters\/\d+$/, 7 * 24 * 3600],
  [/^\/releases\/\d+$/, 7 * 24 * 3600],
  [/^\/database\/search$/, 24 * 3600],
];
const PARAMS = new Set(['type', 'artist', 'release_title', 'title', 'q', 'format', 'per_page', 'page', 'barcode', 'catno', 'label', 'year', 'sort', 'sort_order']);

async function passThrough(url, token, req) {
  const path = url.pathname.slice(3);
  const rule = ALLOWED.find(([re]) => re.test(path));
  if (!rule) return json({ error: 'path not allowed' }, 404);
  if (!token) return json({ error: 'DISCOGS_TOKEN secret is not set' }, 503);
  const q = new URLSearchParams();
  for (const [k, v] of [...url.searchParams].sort()) if (PARAMS.has(k)) q.set(k, v.slice(0, 160));
  const qs = q.toString();
  const target = path + (qs ? '?' + qs : '');
  const cacheKey = new Request('https://nehub-cache.local/dg' + target);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) { const r = new Response(hit.body, hit); r.headers.set('X-NEHub-Cache', 'hit'); return r; }
  const memo = MEMO.get('dg|' + target);
  if (memo && Date.now() - memo.at < MEMO_MS) return json(memo.body, 200, rule[1]);
  let body;
  try { body = await discogs(target, token); }
  catch (e) {
    const status = Number(String(e.message).replace(/\D/g, '')) || 502;
    return json({ error: String(e.message || e) }, status === 404 ? 404 : status === 429 ? 429 : 502);
  }
  if (MEMO.size > 500) MEMO.clear();
  MEMO.set('dg|' + target, { at: Date.now(), body });
  const res = json(body, 200, rule[1]);
  res.headers.set('X-NEHub-Cache', 'miss');
  try { await cache.put(cacheKey, res.clone()); } catch (e) {}
  return res;
}

function headers(token) {
  return { Authorization: 'Discogs token=' + token, 'User-Agent': 'NEHubPrototype/0.3 +https://github.com/boblewis75-boop/Nehub-prototype' };
}

// One Discogs call, retried up to 3 times when Discogs says "slow down" (429).
async function discogs(path, token) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch('https://api.discogs.com' + path, { headers: headers(token) });
    if (r.ok) return r.json();
    if (r.status === 429 && attempt < 1) {
      const wait = Math.min(1500, (Number(r.headers.get('Retry-After')) || 0) * 1000 || 1200 * (attempt + 1));
      await new Promise((res) => setTimeout(res, wait));
      continue;
    }
    throw new Error('Discogs ' + r.status);
  }
}

function remember(key, body) {
  if (MEMO.size > 500) MEMO.clear();
  MEMO.set(key, { at: Date.now(), body });
  return json(body, 200, 86400);
}

function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store' },
  });
}
