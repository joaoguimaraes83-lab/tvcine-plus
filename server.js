// TVCine+ Estreias - Stremio/Nuvio/Arvio catalog addon (no dependencies, Node 18+)
// Public sources only: tvcine.pt sitemap (filmes-e-series pages, newest first)
// + each public film/series page (title, poster, synopsis, cast, showtimes).
// This is NOT the full TVCine+ library (not public) and does not play anything
// with a NOS account: it is a premieres/recent-additions catalog that updates
// itself. Cache 12h. Optional env: TMDB_API_KEY maps titles to IMDb ids (tt...)
// so stream/subtitle addons can find sources; without it ids are tvcine:<slug>.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// A non-numeric PORT would make listen() open a unix socket instead of TCP.
const PORT = /^\d+$/.test(process.env.PORT || '') ? +process.env.PORT : 7000;
const SITE = 'https://www.tvcine.pt';
const TTL = 12 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000; // min gap between refresh attempts (backoff)
const NEGATIVE_MS = 60 * 1000;  // fail fast instead of hammering a down upstream
const MAX_ITEMS = 100;
let cache = { at: 0, items: [] };
let inflight = null;
let lastAttempt = 0;
let lastError = null;

const manifest = {
  id: 'org.tvcine.plus.estreias', version: '0.1.8', name: 'TVCine+',
  description: 'Estreias e novidades dos Canais TVCine / TVCine+, atualizado automaticamente',
  resources: ['catalog', 'meta'], types: ['movie', 'series'],
  idPrefixes: ['tt', 'tvcine:'],
  catalogs: [
    { type: 'movie', id: 'tvcine-estreias', name: 'TVCine+ Estreias', extra: [{ name: 'skip', isRequired: false }] },
    { type: 'movie', id: 'tvcine-filmes', name: 'TVCine+ Filmes', extra: [{ name: 'skip', isRequired: false }] },
    { type: 'series', id: 'tvcine-series', name: 'TVCine+ Séries', extra: [{ name: 'skip', isRequired: false }] },
  ],
  behaviorHints: { configurable: false },
};
const CATALOG_TYPE = { 'tvcine-estreias': 'movie', 'tvcine-filmes': 'movie', 'tvcine-series': 'series' };

const decode = s => (s || '')
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => { const c = +n; return c > 0 && c <= 0x10FFFF ? String.fromCodePoint(c) : ''; })
  .replace(/&amp;/g, '&').trim();
const stripTags = s => decode((s || '').replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
const metaTag = (html, prop) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']*)["']`, 'i'))
    || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'));
  return m ? decode(m[1]) : '';
};
// Only http(s) image URLs reach clients (blocks javascript:/data: posters).
const safeImg = p => {
  if (!p || typeof p !== 'string') return undefined;
  try {
    const u = new URL(p.startsWith('//') ? 'https:' + p : p, SITE);
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : undefined;
  } catch (e) { return undefined; }
};
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; TVCinePlusEstreias/0.1.5)', 'Accept-Language': 'pt-PT' };

// Fetch with a hard size cap and redirect host allowlist: an upstream that
// returns a huge body (or redirects elsewhere) must not OOM / SSRF us.
async function fetchCapped(url, { headers, timeout = 10000, maxBytes = 3 * 1024 * 1024, hosts } = {}) {
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'https:' || (hosts && !hosts.includes(u.hostname)))
      throw new Error('blocked upstream host ' + u.hostname);
    const r = await fetch(u, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      await r.body?.cancel().catch(() => {});
      current = new URL(r.headers.get('location'), u).href;
      continue;
    }
    if (!r.ok) { await r.body?.cancel().catch(() => {}); return { ok: false, status: r.status, text: '' }; }
    const len = +(r.headers.get('content-length') || 0);
    if (len > maxBytes) { await r.body?.cancel().catch(() => {}); throw new Error('upstream body too large'); }
    const reader = r.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new Error('upstream body too large'); }
      chunks.push(value);
    }
    return { ok: true, status: r.status, text: Buffer.concat(chunks).toString('utf8') };
  }
  throw new Error('too many upstream redirects');
}
const tmdbPath = p => typeof p === 'string' && /^\/[\w.\-]+$/.test(p) ? p : null;

async function getText(url) {
  const r = await fetchCapped(url, { headers: HEADERS, timeout: 10000, hosts: ['www.tvcine.pt', 'tvcine.pt'] });
  if (!r.ok) throw new Error(new URL(url).pathname + ' -> ' + r.status);
  return r.text;
}

// Discovery from public pages: homepage highlights (current premieres) first,
// then the /filmes-e-series catalog listing (slug + title + poster, site order).
// (tvcine.pt/sitemap.xml currently returns 500 on their server.)
async function discover() {
  const entries = [];
  const bySlug = new Map();
  const add = e => {
    if (!e.slug) return;
    const prev = bySlug.get(e.slug);
    if (prev) { if (!prev.title && e.title) prev.title = e.title; if (!prev.poster && e.poster) prev.poster = e.poster; return; }
    bySlug.set(e.slug, e); entries.push(e);
  };
  // Partial failure is fine: homepage alone or listing alone still works.
  const settled = await Promise.allSettled([getText(SITE + '/'), getText(SITE + '/filmes-e-series')]);
  settled.forEach(s => { if (s.status === 'rejected') console.log('discover', s.reason.message); });
  const home = settled[0].status === 'fulfilled' ? settled[0].value : '';
  const listing = settled[1].status === 'fulfilled' ? settled[1].value : '';
  if (!home && !listing) throw settled[1].reason || settled[0].reason;
  for (const m of home.matchAll(/\/filmes-e-series\/([a-z0-9\-]+)/gi))
    add({ slug: m[1].toLowerCase(), highlight: true });
  for (const m of listing.matchAll(/href="\/filmes-e-series\/([a-z0-9\-]+)"[^>]*>\s*<img[^>]+data-src="([^"]+)"[^>]*>\s*<p[^>]*>\s*([^<]+)/gi))
    add({ slug: m[1].toLowerCase(), poster: safeImg(decode(m[2])), title: decode(m[3]).replace(/\s+/g, ' ').trim().slice(0, 300) });
  for (const m of listing.matchAll(/\/filmes-e-series\/([a-z0-9\-]+)/gi))
    add({ slug: m[1].toLowerCase() });
  return entries.slice(0, MAX_ITEMS);
}

function parsePage(slug, html) {
  const text = stripTags(html);
  let title = metaTag(html, 'og:title').replace(/^TVCine\s*\|\s*/i, '').trim();
  if (!title) title = decode((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '').replace(/<[^>]+>/g, '');
  title = title.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!title) return null;
  const poster = safeImg(metaTag(html, 'og:image'));
  const yearM = text.match(/\((19|20)\d{2}\)/);
  const year = yearM ? +yearM[0].slice(1, 5) : undefined;
  const runM = text.match(/\b(\d{2,3})\s*m\b/);
  const genreM = text.match(/\b\d{2,3}\s*m\s+([A-ZÀ-Ú][A-Za-zÀ-ú ]{2,30}?)\s*(?:\(|\d{4}|Sinopse)/);
  const synM = text.match(/Sinopse:\s*(.+?)(?:Realizador:|Atores:|Classificação|Sem exibições|Exibições|Relacionados|$)/i);
  const dirM = text.match(/Realizador(?:es)?:\s*(.+?)(?:Atores:|Classificação|Sem exibições|Relacionados|$)/i);
  const castM = text.match(/Atores:\s*(.+?)(?:Classificação|Sem exibições|Relacionados|$)/i);
  const channels = [...new Set([...text.matchAll(/TVCine\s+(Top|Edition|Emotion|Action)/gi)].map(m => 'TVCine ' + m[1]))];
  const isSeries = /-t\d+($|-)/.test(slug) || /\bTemporada\b|\bminissérie\b/i.test(text.slice(0, 4000));
  const list = (m, max) => m ? m[1].split(',').map(s => s.trim().slice(0, 120)).filter(Boolean).slice(0, max) : undefined;
  return {
    slug, title, type: isSeries ? 'series' : 'movie',
    poster: poster || undefined,
    description: synM ? synM[1].trim().slice(0, 2000) : (metaTag(html, 'og:description').slice(0, 2000) || undefined),
    year: year >= 1900 && year <= 2100 ? year : undefined,
    runtime: runM ? runM[1] + ' min' : undefined,
    genres: genreM ? [genreM[1].trim()] : undefined,
    director: list(dirM, 10),
    cast: list(castM, 12),
    channels: channels.length ? channels : undefined,
    hasShowtimes: !/Sem exibições previstas/i.test(text),
  };
}

const GENRES = { 28:'Ação',12:'Aventura',16:'Animação',35:'Comédia',80:'Crime',99:'Documentário',
  18:'Drama',10751:'Família',14:'Fantasia',36:'História',27:'Terror',10402:'Música',9648:'Mistério',
  10749:'Romance',878:'Ficção Científica',10770:'Telefilme',53:'Thriller',10752:'Guerra',37:'Faroeste',
  10759:'Ação e Aventura',10762:'Crianças',10763:'Notícias',10764:'Reality',10765:'Ficção Científica e Fantasia',
  10766:'Novela',10767:'Talk Show',10768:'Guerra e Política' };
async function tmdbImdb(item) {
  const key = process.env.TMDB_API_KEY;
  if (!key) return null;
  try {
    const kind = item.type === 'series' ? 'tv' : 'movie';
    // "A Culpa T1" / "O Poder da Justiça (2025) T2": season suffix and
    // year in the title broke every series TMDB search (0/16 mapped).
    // Audit 2026-12-23: "(VP)"/"(VO)" suffixes left titles unmapped
    // (David (2025) (VP)) and a "(2025)" year in the title was discarded,
    // so search picked an old same-title film (Lulu (2025) -> tt0099484).
    const titleYear = +((item.title.match(/\((\d{4})\)/) || [])[1] || 0) || undefined;
    const knownYear = item.year || titleYear;
    const clean = item.title.replace(/\s+T\d+\s*$/i, '')
      .replace(/\s*\((VP|VO)\)\s*$/i, '').replace(/\s*\(\d{4}\)\s*$/, '')
      .replace(/\s*\((VP|VO)\)\s*$/i, '').trim();
    const q = encodeURIComponent(clean);
    const yr = knownYear ? (kind === 'movie' ? `&year=${knownYear}` : `&first_air_date_year=${knownYear}`) : '';
    const opts = { timeout: 5000, maxBytes: 1024 * 1024, hosts: ['api.themoviedb.org'] };
    const search = async extra => {
      const r = await fetchCapped(`https://api.themoviedb.org/3/search/${kind}?api_key=${encodeURIComponent(key)}&query=${q}${extra}&language=pt-PT`, opts);
      return r.ok ? (JSON.parse(r.text).results || [])[0] : null;
    };
    let hit = await search(yr);
    // Series: year may be the season year, not first-air year. Movies with
    // a known year: no unfiltered fallback (it matched decades-old titles).
    if (!hit && yr && kind === 'tv') hit = await search('');
    if (!hit || !Number.isInteger(hit.id)) return null;
    const hitYear = /^\d{4}-/.test(hit.release_date || hit.first_air_date || '')
      ? +(hit.release_date || hit.first_air_date).slice(0, 4) : undefined;
    if (knownYear && hitYear && kind === 'movie' && Math.abs(hitYear - knownYear) > 1) return null;
    if (knownYear && hitYear && kind === 'tv' && (hitYear > knownYear + 1 || hitYear < knownYear - 10)) return null;
    const r2 = await fetchCapped(`https://api.themoviedb.org/3/${kind}/${hit.id}/external_ids?api_key=${encodeURIComponent(key)}`, opts);
    const imdb = r2.ok ? JSON.parse(r2.text).imdb_id : null;
    const poster = tmdbPath(hit.poster_path), background = tmdbPath(hit.backdrop_path);
    // Audit 2026-12-23: on Render every detail-page fetch failed, so the
    // whole catalog was bare (no description/year/genres on 100/100).
    // Fill from the TMDB hit so a page-fetch outage degrades, not empties.
    return { imdb: /^tt\d{5,}$/.test(imdb || '') && !/^tt0+$/.test(imdb) ? imdb : null, tmdbId: hit.id,
      poster: poster ? 'https://image.tmdb.org/t/p/w500' + poster : null,
      background: background ? 'https://image.tmdb.org/t/p/w1280' + background : null,
      description: typeof hit.overview === 'string' && hit.overview ? hit.overview.slice(0, 2000) : null,
      year: hitYear >= 1900 && hitYear <= 2100 ? hitYear : undefined,
      genres: (Array.isArray(hit.genre_ids) ? hit.genre_ids : []).map(g => GENRES[g]).filter(Boolean) };
  } catch (e) { return null; }
}

async function pool(jobs, size, fn) {
  const out = new Array(jobs.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, async () => {
    while (i < jobs.length) { const k = i++; out[k] = await fn(jobs[k]).catch(() => null); }
  }));
  return out;
}

async function loadItems() {
  // Serve stale cache instantly, refresh in background; share one in-flight load
  // (warmup + first catalog request used to scrape all 100 pages twice).
  if (cache.items.length) {
    if (Date.now() - cache.at >= TTL && !inflight && Date.now() - lastAttempt >= RETRY_MS)
      refreshItems().catch(e => console.log('refresh', e.message));
    return cache.items;
  }
  if (lastError && Date.now() - lastAttempt < NEGATIVE_MS) throw lastError;
  const p = refreshItems();
  p.catch(() => {}); // provisional path below may return before p settles
  // Don't wait for full enrichment: return as soon as the provisional
  // listing catalog exists (enrichment keeps running in background).
  while (!cache.items.length && inflight) await new Promise(r => setTimeout(r, 100));
  if (cache.items.length) return cache.items;
  return p;
}
function refreshItems() {
  if (inflight) return inflight;
  lastAttempt = Date.now();
  inflight = doLoadItems()
    .then(items => { lastError = null; return items; })
    .catch(e => { lastError = e; throw e; })
    .finally(() => { inflight = null; });
  return inflight;
}
async function doLoadItems() {
  const entries = await discover();
  if (!entries.length) throw new Error('TVCine returned no entries'); // keep old cache
  // Phase 1: serve the listing (title+poster) immediately instead of making
  // the first catalog wait ~13s for 100 page fetches; enrichment swaps in.
  // at stays 0 so a failed enrichment retries after backoff instead of
  // pinning the provisional catalog for the full 12h TTL.
  const provisional = entries.filter(e => e.title).map(e => ({
    slug: e.slug, title: e.title, poster: e.poster, highlight: e.highlight,
    type: /-t\d+($|-)/.test(e.slug) ? 'series' : 'movie', id: 'tvcine:' + e.slug,
  }));
  if (provisional.length && !cache.items.length) cache = { at: 0, items: provisional };
  // Concurrency 16 apparently got every detail page refused from Render
  // (audit 2026-12-23: 100/100 fallbacks, while local parsing works).
  // Go gentler, retry once, and count/log failures instead of hiding them.
  let pageFails = 0, firstFail = '';
  const pages = await pool(entries, 4, async entry => {
    let item = null;
    for (let attempt = 0; attempt < 2 && !item; attempt++) {
      try { item = parsePage(entry.slug, await getText(`${SITE}/filmes-e-series/${entry.slug}`)); }
      catch (e) {
        if (!firstFail) firstFail = entry.slug + ': ' + e.message;
        if (attempt === 0) await new Promise(r => setTimeout(r, 1000));
      }
    }
    if (!item) pageFails++;
    if (!item && entry.title)
      item = { slug: entry.slug, title: entry.title, poster: entry.poster,
        type: /-t\d+($|-)/.test(entry.slug) ? 'series' : 'movie' };
    if (item) {
      if (!item.poster && entry.poster) item.poster = entry.poster;
      if (entry.highlight) item.highlight = true;
    }
    return item;
  });
  const items = pages.filter(Boolean);
  if (!items.length) throw new Error('TVCine pages yielded no items'); // provisional/old cache kept
  const deadline = Date.now() + 90000; // enrichment must not block refresh forever
  await pool(items, 10, async item => {
    const mapped = Date.now() < deadline ? await tmdbImdb(item) : null;
    item.id = (mapped && mapped.imdb) || ('tvcine:' + item.slug);
    if (mapped && mapped.tmdbId) item.tmdbId = mapped.tmdbId;
    if (mapped && mapped.poster && !item.poster) item.poster = mapped.poster;
    if (mapped && mapped.background) item.background = mapped.background;
    if (mapped && mapped.description && !item.description) item.description = mapped.description;
    if (mapped && mapped.year && !item.year) item.year = mapped.year;
    if (mapped && mapped.genres && mapped.genres.length && !item.genres) item.genres = mapped.genres;
  });
  // A mostly-unparsed catalog must not be pinned for the full 12h TTL:
  // expire it in 30 min so detail pages are retried soon.
  const bare = items.filter(i => !i.description).length;
  cache = { at: bare > items.length / 2 ? Date.now() - TTL + 30 * 60 * 1000 : Date.now(), items };
  if (pageFails) console.log('TVCine+ detail pages failed:', pageFails, '/', entries.length, 'first:', firstFail);
  console.log('TVCine+ items loaded:', items.length,
    'filmes:', items.filter(i => i.type === 'movie').length,
    'series:', items.filter(i => i.type === 'series').length,
    'with imdb:', items.filter(i => i.id.startsWith('tt')).length);
  return cache.items;
}

// Series meta had NO videos: opening a series gave no episodes to pick,
// so stream/subtitle addons never got an episode id. Build episodes from
// TMDB seasons when mapped; fall back to the season in the slug/title.
// Cached with TTL + size cap; failures/fallbacks expire sooner so a
// transient TMDB error is not pinned until restart.
const videosCache = new Map(); // id -> { at, ttl, videos }
async function seriesVideos(it) {
  const hit = videosCache.get(it.id);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.videos;
  let videos;
  let ttl = 60 * 60 * 1000; // fallback/failure: retry in 1h
  const key = process.env.TMDB_API_KEY;
  if (key && Number.isInteger(it.tmdbId)) {
    try {
      const r = await fetchCapped(`https://api.themoviedb.org/3/tv/${it.tmdbId}?api_key=${encodeURIComponent(key)}&language=pt-PT`,
        { timeout: 5000, maxBytes: 1024 * 1024, hosts: ['api.themoviedb.org'] });
      if (r.ok) {
        const d = JSON.parse(r.text); videos = [];
        for (const s of d.seasons || []) {
          if (!Number.isInteger(s.season_number) || s.season_number < 1 || s.season_number > 100) continue;
          if (!Number.isInteger(s.episode_count) || s.episode_count < 1) continue;
          const released = /^\d{4}-\d{2}-\d{2}$/.test(s.air_date || '') ? s.air_date + 'T00:00:00.000Z' : undefined;
          for (let ep = 1; ep <= Math.min(s.episode_count, 500) && videos.length < 2500; ep++)
            videos.push({ id: `${it.id}:${s.season_number}:${ep}`, title: `Episódio ${ep}`,
              season: s.season_number, episode: ep, released });
        }
        if (videos.length) ttl = 24 * 60 * 60 * 1000; else videos = undefined;
      }
    } catch (e) { /* fall through */ }
  }
  if (!videos) {
    const season = +((it.slug.match(/-t(\d+)(?:-|$)/) || it.title.match(/\bT(\d+)\s*$/i) || [])[1] || 1);
    videos = Array.from({ length: 30 }, (_, i) => ({ id: `${it.id}:${season}:${i + 1}`,
      title: `Episódio ${i + 1}`, season, episode: i + 1 }));
  }
  if (videosCache.size >= 200) videosCache.delete(videosCache.keys().next().value);
  videosCache.set(it.id, { at: Date.now(), ttl, videos });
  return videos;
}
const metaPreview = it => ({ id: it.id, type: it.type, name: it.title,
  poster: it.poster, posterShape: 'poster', background: it.background,
  description: it.description, releaseInfo: it.year ? String(it.year) : undefined,
  genres: it.genres, runtime: it.runtime,
  links: [{ name: 'TVCine', category: 'TVCine', url: `${SITE}/filmes-e-series/${it.slug}` }] });

// Static tiles read once at startup (was: sync 647KB read per request).
const STATIC = {};
for (const name of ['icon.png', 'tile.webp']) {
  try {
    const buf = fs.readFileSync(path.join(__dirname, name));
    STATIC['/' + name] = { buf, etag: '"' + crypto.createHash('sha1').update(buf).digest('hex') + '"',
      type: name.endsWith('.png') ? 'image/png' : 'image/webp' };
  } catch (e) { /* tile absent: route 404s */ }
}

const server = http.createServer(async (req, res) => {
  const send = (code, body, cacheCtl) => {
    if (res.headersSent || res.writableEnded) return;
    const payload = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': cacheCtl || (code === 200 ? 'public, max-age=300, stale-while-revalidate=3600' : 'no-store') });
    res.end(req.method === 'HEAD' ? undefined : payload);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'method not allowed' });
    if (url.pathname === '/' || url.pathname === '/health')
      return send(200, { ok: true, service: 'TVCine+', items: cache.items.length,
        updatedAt: cache.at ? new Date(cache.at).toISOString() : null,
        tmdbConfigured: Boolean(process.env.TMDB_API_KEY) });
    if (url.pathname === '/manifest.json') {
      // Host header is client-controlled: only reflect a plain hostname.
      const host = req.headers.host || '';
      const base = /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? `https://${host}` : null;
      return send(200, base ? { ...manifest, logo: base + '/icon.png', background: base + '/tile.webp' } : manifest);
    }
    if (STATIC[url.pathname]) {
      const file = STATIC[url.pathname];
      if (req.headers['if-none-match'] === file.etag) {
        res.writeHead(304, { 'Access-Control-Allow-Origin': '*', ETag: file.etag, 'Cache-Control': 'public, max-age=86400' });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': file.type, 'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff', ETag: file.etag, 'Cache-Control': 'public, max-age=86400' });
      return res.end(req.method === 'HEAD' ? undefined : file.buf);
    }
    // Nuvio appends extras: /catalog/movie/<id>/genre=...json or skip=100.json
    let m = url.pathname.match(/^\/catalog\/(movie|series)\/(tvcine-estreias|tvcine-filmes|tvcine-series)(?:\/([^/]+))?\.json$/);
    if (m) {
      if (CATALOG_TYPE[m[2]] !== m[1]) return send(404, { error: 'not found' });
      let extra = '';
      try { extra = decodeURIComponent(m[3] || ''); } catch (e) { return send(400, { error: 'bad request' }); }
      const skip = Math.min(+(extra.match(/skip=(\d{1,6})/) || [])[1] || 0, 10000);
      let items = await loadItems();
      if (m[2] === 'tvcine-filmes') items = items.filter(i => i.type === 'movie');
      if (m[2] === 'tvcine-series') items = items.filter(i => i.type === 'series');
      // estreias: everything recent, movies first in a movie catalog
      if (m[2] === 'tvcine-estreias') items = items.filter(i => i.type === 'movie').slice(0, 30);
      const seenIds = new Set();
      items = items.filter(i => seenIds.has(i.id) ? false : seenIds.add(i.id));
      return send(200, { metas: items.slice(skip, skip + 100).map(metaPreview) }, cache.at ? undefined : 'no-store');
    }
    m = url.pathname.match(/^\/meta\/(movie|series)\/(.{1,128})\.json$/);
    if (m) {
      let id;
      try { id = decodeURIComponent(m[2]); } catch (e) { return send(400, { error: 'bad request' }); }
      const items = await loadItems();
      const it = items.find(x => x.id === id);
      if (!it || it.type !== m[1]) return send(404, { meta: null });
      return send(200, { meta: { ...metaPreview(it), type: it.type,
        videos: it.type === 'series' ? await seriesVideos(it) : undefined,
        cast: it.cast, director: it.director,
        description: [it.description,
          it.channels ? 'Canais: ' + it.channels.join(', ') : null].filter(Boolean).join('\n\n') || undefined } },
        cache.at ? undefined : 'no-store');
    }
    send(404, { error: 'not found' });
  } catch (e) { console.log(e); send(500, { error: 'internal error' }); }
});
server.headersTimeout = 15000;
server.requestTimeout = 120000;
server.keepAliveTimeout = 5000;
server.maxConnections = 200;
process.on('unhandledRejection', e => console.log('unhandledRejection', e && e.message));
for (const sig of ['SIGTERM', 'SIGINT'])
  process.on(sig, () => server.close(() => process.exit(0)));
server.listen(PORT, () => { console.log('TVCine+ on', PORT); loadItems().catch(e => console.log('warmup', e.message)); });
