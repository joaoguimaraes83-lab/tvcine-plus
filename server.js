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
const PORT = process.env.PORT || 7000;
const SITE = 'https://www.tvcine.pt';
const TTL = 12 * 60 * 60 * 1000;
const MAX_ITEMS = 100;
let cache = { at: 0, items: [] };
let inflight = null;

const manifest = {
  id: 'org.tvcine.plus.estreias', version: '0.1.4', name: 'TVCine+',
  description: 'Estreias e novidades dos Canais TVCine / TVCine+, atualizado automaticamente',
  resources: ['catalog', 'meta'], types: ['movie', 'series'],
  idPrefixes: ['tt', 'tvcine:'],
  catalogs: [
    { type: 'movie', id: 'tvcine-estreias', name: 'TVCine+ Estreias', extra: [{ name: 'genre', isRequired: false }, { name: 'skip', isRequired: false }] },
    { type: 'movie', id: 'tvcine-filmes', name: 'TVCine+ Filmes', extra: [{ name: 'genre', isRequired: false }, { name: 'skip', isRequired: false }] },
    { type: 'series', id: 'tvcine-series', name: 'TVCine+ Séries', extra: [{ name: 'genre', isRequired: false }, { name: 'skip', isRequired: false }] },
  ],
  behaviorHints: { configurable: false },
};

const decode = s => (s || '')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).trim();
const stripTags = s => decode((s || '').replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
const metaTag = (html, prop) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']*)["']`, 'i'))
    || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'));
  return m ? decode(m[1]) : '';
};
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; TVCinePlusEstreias/0.1)', 'Accept-Language': 'pt-PT' };

async function getText(url) {
  const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(url + ' -> ' + r.status);
  return r.text();
}

// Discovery from public pages: homepage highlights (current premieres) first,
// then the /filmes-e-series catalog listing (slug + title + poster, site order).
// (tvcine.pt/sitemap.xml currently returns 500 on their server.)
async function discover() {
  const entries = [];
  const seen = new Set();
  const bySlug = new Map();
  const add = e => {
    if (!e.slug) return;
    const prev = bySlug.get(e.slug);
    if (prev) { if (!prev.title && e.title) prev.title = e.title; if (!prev.poster && e.poster) prev.poster = e.poster; return; }
    seen.add(e.slug); bySlug.set(e.slug, e); entries.push(e);
  };
  const [home, listing] = await Promise.all([
    getText(SITE + '/').catch(e => { console.log('home', e.message); return ''; }),
    getText(SITE + '/filmes-e-series'),
  ]);
  for (const m of home.matchAll(/\/filmes-e-series\/([a-z0-9\-]+)/gi))
    add({ slug: m[1], highlight: true });
  for (const m of listing.matchAll(/href="\/filmes-e-series\/([a-z0-9\-]+)"[^>]*>\s*<img[^>]+data-src="([^"]+)"[^>]*>\s*<p[^>]*>\s*([^<]+)/gi))
    add({ slug: m[1], poster: decode(m[2]), title: decode(m[3]).replace(/\s+/g, ' ').trim() });
  for (const m of listing.matchAll(/\/filmes-e-series\/([a-z0-9\-]+)/gi))
    add({ slug: m[1] });
  return entries.slice(0, MAX_ITEMS);
}

function parsePage(slug, html) {
  const text = stripTags(html);
  let title = metaTag(html, 'og:title').replace(/^TVCine\s*\|\s*/i, '').trim();
  if (!title) title = decode((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '').replace(/<[^>]+>/g, '');
  title = title.replace(/\s+/g, ' ').trim();
  if (!title) return null;
  const poster = metaTag(html, 'og:image');
  const yearM = text.match(/\((19|20)\d{2}\)/);
  const runM = text.match(/\b(\d{2,3})\s*m\b/);
  const genreM = text.match(/\b\d{2,3}\s*m\s+([A-ZÀ-Ú][A-Za-zÀ-ú ]{2,30}?)\s*(?:\(|\d{4}|Sinopse)/);
  const synM = text.match(/Sinopse:\s*(.+?)(?:Realizador:|Atores:|Classificação|Sem exibições|Exibições|Relacionados|$)/i);
  const dirM = text.match(/Realizador(?:es)?:\s*(.+?)(?:Atores:|Classificação|Sem exibições|Relacionados|$)/i);
  const castM = text.match(/Atores:\s*(.+?)(?:Classificação|Sem exibições|Relacionados|$)/i);
  const channels = [...new Set([...text.matchAll(/TVCine\s+(Top|Edition|Emotion|Action)/gi)].map(m => 'TVCine ' + m[1]))];
  const isSeries = /-t\d+($|-)/.test(slug) || /\bTemporada\b|\bminissérie\b/i.test(text.slice(0, 4000));
  return {
    slug, title, type: isSeries ? 'series' : 'movie',
    poster: poster || undefined,
    description: synM ? synM[1].trim() : (metaTag(html, 'og:description') || undefined),
    year: yearM ? +yearM[0].slice(1, 5) : undefined,
    runtime: runM ? runM[1] + ' min' : undefined,
    genres: genreM ? [genreM[1].trim()] : undefined,
    director: dirM ? dirM[1].split(',').map(s => s.trim()).filter(Boolean) : undefined,
    cast: castM ? castM[1].split(',').map(s => s.trim()).filter(Boolean).slice(0, 12) : undefined,
    channels: channels.length ? channels : undefined,
    hasShowtimes: !/Sem exibições previstas/i.test(text),
  };
}

async function tmdbImdb(item) {
  const key = process.env.TMDB_API_KEY;
  if (!key) return null;
  try {
    const kind = item.type === 'series' ? 'tv' : 'movie';
    // "A Culpa T1" / "O Poder da Justiça (2025) T2": season suffix and
    // year in the title broke every series TMDB search (0/16 mapped).
    const clean = item.title.replace(/\s+T\d+\s*$/i, '').replace(/\s*\(\d{4}\)\s*$/, '').trim();
    const q = encodeURIComponent(clean);
    const yr = item.year ? (kind === 'movie' ? `&year=${item.year}` : `&first_air_date_year=${item.year}`) : '';
    let r = await fetch(`https://api.themoviedb.org/3/search/${kind}?api_key=${key}&query=${q}${yr}&language=pt-PT`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    let hit = ((await r.json()).results || [])[0];
    if (!hit && yr) { // year may be the season year, not first-air year
      r = await fetch(`https://api.themoviedb.org/3/search/${kind}?api_key=${key}&query=${q}&language=pt-PT`, { signal: AbortSignal.timeout(8000) });
      if (r.ok) hit = ((await r.json()).results || [])[0];
    }
    if (!hit) return null;
    const r2 = await fetch(`https://api.themoviedb.org/3/${kind}/${hit.id}/external_ids?api_key=${key}`, { signal: AbortSignal.timeout(8000) });
    const imdb = r2.ok ? (await r2.json()).imdb_id : null;
    return { imdb: imdb || null, tmdbId: hit.id,
      poster: hit.poster_path ? 'https://image.tmdb.org/t/p/w500' + hit.poster_path : null,
      background: hit.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + hit.backdrop_path : null };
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
    if (Date.now() - cache.at >= TTL && !inflight)
      refreshItems().catch(e => console.log('refresh', e.message));
    return cache.items;
  }
  const p = refreshItems();
  // Don't wait for full enrichment: return as soon as the provisional
  // listing catalog exists (enrichment keeps running in background).
  while (!cache.items.length && inflight) await new Promise(r => setTimeout(r, 100));
  if (cache.items.length) return cache.items;
  return p;
}
function refreshItems() {
  if (inflight) return inflight;
  inflight = doLoadItems().finally(() => { inflight = null; });
  return inflight;
}
async function doLoadItems() {
  const entries = await discover();
  // Phase 1: serve the listing (title+poster) immediately instead of making
  // the first catalog wait ~13s for 100 page fetches; enrichment swaps in.
  const provisional = entries.filter(e => e.title).map(e => ({
    slug: e.slug, title: e.title, poster: e.poster, highlight: e.highlight,
    type: /-t\d+($|-)/.test(e.slug) ? 'series' : 'movie', id: 'tvcine:' + e.slug,
  }));
  if (provisional.length && !cache.items.length) cache = { at: Date.now(), items: provisional };
  const pages = await pool(entries, 16, async entry => {
    let item = null;
    try { item = parsePage(entry.slug, await getText(`${SITE}/filmes-e-series/${entry.slug}`)); }
    catch (e) { /* fall back to listing data */ }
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
  await pool(items, 10, async item => {
    const mapped = await tmdbImdb(item);
    item.id = (mapped && mapped.imdb) || ('tvcine:' + item.slug);
    if (mapped && mapped.tmdbId) item.tmdbId = mapped.tmdbId;
    if (mapped && mapped.poster && !item.poster) item.poster = mapped.poster;
    if (mapped && mapped.background) item.background = mapped.background;
  });
  if (items.length) cache = { at: Date.now(), items };
  console.log('TVCine+ items loaded:', items.length,
    'filmes:', items.filter(i => i.type === 'movie').length,
    'series:', items.filter(i => i.type === 'series').length,
    'with imdb:', items.filter(i => i.id.startsWith('tt')).length);
  return cache.items;
}

// Series meta had NO videos: opening a series gave no episodes to pick,
// so stream/subtitle addons never got an episode id. Build episodes from
// TMDB seasons when mapped; fall back to the season in the slug/title.
const videosCache = new Map();
async function seriesVideos(it) {
  if (videosCache.has(it.id)) return videosCache.get(it.id);
  let videos;
  const key = process.env.TMDB_API_KEY;
  if (key && it.tmdbId) {
    try {
      const r = await fetch(`https://api.themoviedb.org/3/tv/${it.tmdbId}?api_key=${key}&language=pt-PT`, { signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        const d = await r.json(); videos = [];
        for (const s of d.seasons || []) {
          if (!s.season_number || !s.episode_count) continue;
          for (let ep = 1; ep <= s.episode_count && videos.length < 2500; ep++)
            videos.push({ id: `${it.id}:${s.season_number}:${ep}`, title: `Episódio ${ep}`,
              season: s.season_number, episode: ep,
              released: s.air_date ? s.air_date + 'T00:00:00.000Z' : undefined });
        }
        if (!videos.length) videos = undefined;
      }
    } catch (e) { /* fall through */ }
  }
  if (!videos && it.id.startsWith('tt')) {
    const season = +((it.slug.match(/-t(\d+)(?:-|$)/) || it.title.match(/\bT(\d+)\s*$/i) || [])[1] || 1);
    videos = Array.from({ length: 30 }, (_, i) => ({ id: `${it.id}:${season}:${i + 1}`,
      title: `Episódio ${i + 1}`, season, episode: i + 1 }));
  }
  videosCache.set(it.id, videos);
  return videos;
}
const metaPreview = it => ({ id: it.id, type: it.type, name: it.title,
  poster: it.poster, posterShape: 'poster', background: it.background,
  description: it.description, releaseInfo: it.year ? String(it.year) : undefined,
  genres: it.genres, runtime: it.runtime,
  links: [{ name: 'TVCine', category: 'TVCine', url: `${SITE}/filmes-e-series/${it.slug}` }] });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': code === 200 ? 'public, max-age=300, stale-while-revalidate=3600' : 'no-store' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
    if (url.pathname === '/' || url.pathname === '/health')
      return send(200, { ok: true, service: 'TVCine+', items: cache.items.length,
        updatedAt: cache.at ? new Date(cache.at).toISOString() : null,
        tmdbConfigured: Boolean(process.env.TMDB_API_KEY) });
    if (url.pathname === '/manifest.json') {
      const base = `https://${req.headers.host}`;
      return send(200, { ...manifest, logo: base + '/icon.png', background: base + '/tile.webp' });
    }
    if (url.pathname === '/icon.png' || url.pathname === '/tile.webp') {
      const file = path.join(__dirname, url.pathname.slice(1));
      if (fs.existsSync(file)) {
        res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.png') ? 'image/png' : 'image/webp',
          'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=86400' });
        return res.end(fs.readFileSync(file));
      }
      return send(404, { error: 'not found' });
    }
    // Nuvio appends extras: /catalog/movie/<id>/genre=...json or skip=100.json
    let m = url.pathname.match(/^\/catalog\/(movie|series)\/(tvcine-estreias|tvcine-filmes|tvcine-series)(?:\/([^/]+))?\.json$/);
    if (m) {
      const extra = decodeURIComponent(m[3] || '');
      const skip = +(extra.match(/skip=(\d+)/) || [])[1] || 0;
      let items = await loadItems();
      if (m[2] === 'tvcine-filmes') items = items.filter(i => i.type === 'movie');
      if (m[2] === 'tvcine-series') items = items.filter(i => i.type === 'series');
      // estreias: everything recent, movies first in a movie catalog
      if (m[2] === 'tvcine-estreias') items = items.filter(i => i.type === 'movie').slice(0, 30);
      return send(200, { metas: items.slice(skip, skip + 100).map(metaPreview) });
    }
    m = url.pathname.match(/^\/meta\/(movie|series)\/(.+)\.json$/);
    if (m) {
      const items = await loadItems();
      const it = items.find(x => x.id === decodeURIComponent(m[2]));
      if (!it) return send(404, { meta: null });
      return send(200, { meta: { ...metaPreview(it), type: it.type,
        videos: it.type === 'series' ? await seriesVideos(it) : undefined,
        cast: it.cast, director: it.director,
        description: [it.description,
          it.channels ? 'Canais: ' + it.channels.join(', ') : null].filter(Boolean).join('\n\n') || undefined } });
    }
    send(404, { error: 'not found' });
  } catch (e) { console.log(e); send(500, { error: String(e.message || e) }); }
});
server.listen(PORT, () => { console.log('TVCine+ on', PORT); loadItems().catch(e => console.log('warmup', e.message)); });
