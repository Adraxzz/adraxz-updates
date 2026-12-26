'use strict';
/* Adraxz - lightweight Spotify controller. Talks to the Spotify Web API
   (Authorization Code + PKCE, no secret). Runs in demo mode until connected. */

const API = 'https://api.spotify.com/v1';
const REDIRECT = 'http://127.0.0.1:8888/callback';
const SCOPES = [
  'streaming', 'user-read-email', 'user-read-private', 'user-read-playback-state', 'user-modify-playback-state',
  'user-read-currently-playing', 'user-library-read', 'user-library-modify',
  'playlist-read-private', 'playlist-read-collaborative',
  'playlist-modify-private', 'playlist-modify-public',
  'user-top-read', 'user-read-recently-played',  // for the DJ
].join(' ');

const $ = (s, r = document) => r.querySelector(s);
const host = () => window.pywebview && window.pywebview.api;
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem('mono.' + k)); } catch { return null; } },
  set(k, v) { localStorage.setItem('mono.' + k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem('mono.' + k); },
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (ms) => { ms = Math.max(0, ms || 0); const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ICON = {
  play: '<svg viewBox="0 0 24 24" class="solid"><path d="M7.5 4.8v14.4c0 .8.9 1.3 1.6.8l11-7.2c.6-.4.6-1.2 0-1.6l-11-7.2c-.7-.5-1.6 0-1.6.8z"/></svg>',
  plus: '<svg viewBox="0 0 64 64"><path d="M32 8v48M8 32h48"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M20 12H4M10.5 5.5 4 12l6.5 6.5"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24"><path d="M3 7h3.5c2.2 0 3.6 1.2 4.8 3.2l1.4 2.6c1.2 2 2.6 3.2 4.8 3.2H21M18 13l3 3-3 3M3 17h3.5c1.3 0 2.3-.4 3.1-1.2M14.4 8.2c.8-.8 1.8-1.2 3.1-1.2H21M18 4l3 3-3 3"/></svg>',
  computer: '<svg viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="12" rx="1.5"/><path d="M8 20h8M12 16.5V20"/></svg>',
  phone: '<svg viewBox="0 0 24 24"><rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18.5h2"/></svg>',
  speaker: '<svg viewBox="0 0 24 24"><rect x="5.5" y="2.5" width="13" height="19" rx="2"/><circle cx="12" cy="14" r="3.5"/><circle cx="12" cy="7" r="1"/></svg>',
  launch: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
};

/* ------------------------------------------------------------------ state */
const state = {
  demo: true,
  tab: store.get('v2') && ['home', 'library'].includes(store.get('tab')) ? store.get('tab') : 'home',  // 2.0 opens on Home once
  lib: ['playlists', 'albums', 'songs'].includes(store.get('lib')) ? store.get('lib') : 'playlists',
  view: null,          // {name:'playlists'|'albums'|'songs'} | {name:'detail',kind,id} | {name:'search',q}
  pb: null,            // Spotify playback state (same shape in demo mode)
  pbAt: 0,             // performance.now() when pb was taken
  liked: false,
  me: null,
};
/* ------------------------------------------------------------------ settings */
const SETTINGS_DEFAULT = { builtin: true, autoLaunch: true, closeSpotify: true, rememberVolume: true, glow: true, lyrics: true, djVoice: true, djVoiceName: '', glass: 0.42, size: 'small', onTop: false, widget: false, discord: false, discordId: '',
  theme: 'living', accent: '#a78bfa', bg: 'art', viz: 'bars', albumLayout: 'grid', motion: 'signature', particles: true };
const settings = { ...SETTINGS_DEFAULT, ...(store.get('settings') || {}) };
if (!store.get('settings')?.bg && store.get('settings')?.glow === false) settings.bg = 'glass';  // from 1.x: no ambient glow
const ZOOM = { small: 0.82, large: 1 };
function saveSettings() {
  store.set('settings', settings);
  try { host()?.save_settings(settings); } catch { /* browser preview */ }
}
function applyLook() {
  const root = document.documentElement;
  root.style.setProperty('--glass', `rgba(12, 12, 14, ${settings.glass.toFixed(2)})`);
  root.style.zoom = ZOOM[settings.size] || 1;
  const b = document.body;
  for (const t of ['living', 'mono', 'custom']) b.classList.toggle('theme-' + t, settings.theme === t);
  for (const g of ['art', 'glass', 'image']) b.classList.toggle('bg-' + g, settings.bg === g);
  b.classList.toggle('reduce', settings.motion === 'off');
  b.classList.toggle('viz-off', settings.viz === 'off');
  const data = settings.bg === 'image' ? store.get('bgImage') : null;
  $('#atmoImg').style.backgroundImage = data ? `url("${data}")` : '';
  applyPalette();
}

const items = new Map(); // "album:id" / "playlist:id" -> normalized item
const lists = new Map(); // rendered song lists, for click-to-play
let listSeq = 0;

/* ------------------------------------------------------------------ auth (PKCE) */
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function login() {
  const clientId = store.get('clientId');
  if (!clientId) return openConnect();
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  store.set('verifier', verifier);
  location.href = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: REDIRECT,
    code_challenge_method: 'S256', code_challenge: challenge, scope: SCOPES,
  });
}

async function tokenRequest(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(j.error_description || j.error || 'Spotify login failed');
    e.auth = true;
    e.rejected = r.status === 400 || r.status === 401;  // Spotify said no (not a network problem)
    throw e;
  }
  const old = store.get('token');
  const t = { access: j.access_token, refresh: j.refresh_token || params.refresh_token || old?.refresh, scope: j.scope ?? old?.scope ?? '',
    exp: Date.now() + (j.expires_in - 60) * 1000, at: Date.now() };
  store.set('token', t);
  await saveTokenCopy(t);
  return t;
}

/* A copy of the login lives in Adraxz's own encrypted file, written at once, so a
   crash can't leave only an old, already replaced login key behind. */
function whenHost(ms = 4000) {
  if (host() || !window.chrome?.webview) return Promise.resolve(host());
  return new Promise((res) => {
    const done = () => res(host());
    window.addEventListener('pywebviewready', done, { once: true });
    setTimeout(done, ms);
  });
}
async function saveTokenCopy(t) { try { await (await whenHost())?.save_token(t); } catch { /* preview */ } }
async function loadTokenCopy() { try { return (await (await whenHost())?.load_token()) || null; } catch { return null; } }
async function restoreNewestToken() {
  const mine = store.get('token'), copy = await loadTokenCopy();
  if (copy?.refresh && (!mine || (copy.at || 0) > (mine.at || 0))) store.set('token', copy);
  else if (mine && !copy) saveTokenCopy(mine);
}

async function handleCallback() {
  if (location.pathname !== '/callback') return;
  const q = new URLSearchParams(location.search);
  history.replaceState(null, '', '/');
  if (q.get('error')) { toast('Spotify login was cancelled'); return; }
  if (!q.get('code')) return;
  await tokenRequest({
    grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT,
    client_id: store.get('clientId'), code_verifier: store.get('verifier'),
  });
  store.del('verifier');
  toast('Connected to Spotify');
}

let refreshing = null;
async function accessToken(force) {
  let t = store.get('token');
  if (!t) { const e = new Error('Not connected'); e.auth = true; throw e; }
  if (force || Date.now() > t.exp) {
    refreshing ||= renewLogin(t).finally(() => { refreshing = null; });
    t = await refreshing;
  }
  return t.access;
}

async function renewLogin(t) {
  const renew = (refresh) => tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh, client_id: store.get('clientId') });
  try {
    return await renew(t.refresh);
  } catch (e) {
    if (!e.rejected) { e.auth = false; throw e; }  // offline or Spotify hiccup: keep you signed in, try later
    // the key may have been replaced by a renewal this page never saw: try the saved copy
    const copy = await loadTokenCopy();
    if (copy?.refresh && copy.refresh !== t.refresh) {
      try { return await renew(copy.refresh); } catch (e2) { if (!e2.rejected) { e2.auth = false; throw e2; } }
    }
    logout(true);
    throw e;
  }
}

/* Spotify limits how many requests one Client ID may make in about 30 seconds, counted for
   everyone who uses that Client ID together. When it answers 429 ("too many requests"),
   Adraxz sends nothing for as long as Spotify asks (or 5, 10, 20... s up to 2 minutes),
   says so once, and writes a line in adraxz.log with what it had been asking for. */
const rate = { until: 0, strikes: 0, told: 0, logged: 0, sent: [] };
const busyText = () => `Spotify is busy. Adraxz will try again in ${Math.max(1, Math.ceil((rate.until - Date.now()) / 1000))} s`;
function busyError() { const e = new Error(busyText()); e.status = 429; e.busy = true; return e; }
function noteRateLimit(r, method, path) {
  const ra = parseInt(r.headers.get('Retry-After') || '', 10);
  rate.strikes++;
  const wait = (ra > 0 ? ra : Math.min(120, 5 * 2 ** (rate.strikes - 1))) * 1000;
  rate.until = Date.now() + wait;
  if (Date.now() - rate.logged < 60000) return;  // one line a minute is enough
  rate.logged = Date.now();
  const recent = rate.sent.filter((x) => x.t > Date.now() - 60000);
  const by = {};
  recent.forEach((x) => { by[x.p] = (by[x.p] || 0) + 1; });
  const top = Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([p, n]) => `${n}x ${p}`).join(', ');
  try { host()?.page_log(`Spotify said too many requests (${method} ${path.split('?')[0]}), waiting ${Math.round(wait / 1000)} s` +
    `${ra > 0 ? '' : ' (no Retry-After)'}; this Adraxz sent ${recent.length} requests in the last minute: ${top}`); } catch { /* preview */ }
}

async function api(path, { method = 'GET', body, retry = true } = {}) {
  if (Date.now() < rate.until) throw busyError();
  rate.sent.push({ t: Date.now(), p: method + ' ' + path.split('?')[0].replace(/[0-9A-Za-z]{22}/g, ':id') });
  if (rate.sent.length > 400) rate.sent.splice(0, 200);
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: 'Bearer ' + await accessToken(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && retry) { await accessToken(true); return api(path, { method, body, retry: false }); }
  if (r.status === 429) { noteRateLimit(r, method, path); throw busyError(); }
  if (r.ok) rate.strikes = 0;
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch { /* not json */ }
  if (!r.ok) {
    const e = new Error(j?.error?.message || `Spotify error ${r.status}`);
    e.status = r.status; e.reason = j?.error?.reason || ''; throw e;
  }
  return j;
}

function logout(expired) {
  if (listen.cur?.ms >= 5000) store.set('listenNow', listenRec());
  stopWebPlayer();
  store.del('token'); store.del('meId');
  try { host()?.clear_token(); } catch { /* preview */ }
  if (expired) toast('Spotify session expired, please connect again');
  setTimeout(() => location.replace('/'), expired ? 1200 : 0);
}

/* ------------------------------------------------------------------ normalizing */
function pickImg(images, min = 300) {
  if (!images || !images.length) return null;
  const sized = images.filter((i) => i.width);
  if (!sized.length) return images[0].url;
  const ok = sized.filter((i) => i.width >= min).sort((a, b) => a.width - b.width);
  return (ok[0] || sized.sort((a, b) => b.width - a.width)[0]).url;
}
const fallbackArt = (id) => window.makeArt(id || 'x', 'moon');

function normAlbum(a) {
  const it = { kind: 'album', id: a.id, uri: a.uri, name: a.name, sub: (a.artists || []).map((x) => x.name).join(', '), img: pickImg(a.images) || fallbackArt(a.id), count: a.total_tracks };
  items.set('album:' + a.id, it); return it;
}
function normPlaylist(p) {
  const count = p.tracks?.total ?? p.items?.total ?? 0;
  const it = { kind: 'playlist', id: p.id, uri: p.uri, name: p.name, sub: `${count.toLocaleString()} songs`, img: pickImg(p.images) || fallbackArt(p.id), count, owner: p.owner?.display_name };
  items.set('playlist:' + p.id, it); return it;
}
function normTrack(t, albumImg) {
  if (!t || !t.id || t.type === 'episode') return null;
  return { id: t.id, uri: t.uri, name: t.name, artists: (t.artists || []).map((x) => x.name).join(', '), album: t.album?.name || '', img: pickImg(t.album?.images, 64) || albumImg || fallbackArt(t.id), explicit: t.explicit, dur: t.duration_ms };
}
const trackItem = (it) => (it ? (it.track && typeof it.track === 'object' ? it.track : it.item || it.track) : null);

/* ------------------------------------------------------------------ demo data */
const DEMO = (() => {
  const A = (id, name, artist, motif, label) => ({ kind: 'album', id, uri: 'demo:album:' + id, name, sub: artist, img: window.makeArt(id, motif, label) });
  const albums = [
    A('a1', 'Static Hymns', 'Vael', 'text', 'STATIC'),
    A('a2', 'Low Horizon', 'Kio Marr', 'figure'),
    A('a3', 'Afterglow', 'Nightshift', 'hood'),
    A('a4', 'Five Points', 'Orbitals', 'star'),
    A('a5', 'Cold Signal', 'Juno Vale', 'moon'),
    A('a6', 'Halo Effect', 'Saint Ash', 'halo'),
    A('a7', 'Grey Matter', 'Vael', 'swirl'),
    A('a8', 'Summit', 'Paper Atlas', 'mountain'),
    A('a9', 'Perimeter', 'Rook', 'fence'),
    A('a10', 'Overcast', 'Lumen Field', 'clouds'),
    A('a11', 'Vigil', 'Kio Marr', 'cross'),
    A('a12', 'Night Bloom', 'Saint Ash', 'text', 'BLOOM'),
  ];
  const P = (id, name, n, motif) => ({ kind: 'playlist', id, uri: 'demo:playlist:' + id, name, sub: `${n.toLocaleString()} songs`, img: window.makeArt(id, motif), count: n });
  const playlists = [
    P('p1', 'Chill Vibes', 124, 'halo'), P('p2', 'Workout', 96, 'clouds'), P('p3', 'Late Night', 207, 'cross'),
    P('p4', 'Anime', 521, 'hood'), P('p5', 'Gaming', 378, 'mountain'), P('p6', 'Rap', 642, 'fence'), P('p7', 'Favorites', 1103, 'swirl'),
  ];
  const names = ['Skyline', 'Neon Rain', 'Glass Wings', 'Paper Moon', 'Signal Lost', 'Cold Open', 'Drift', 'Afterhours', 'Silver Line', 'Ghost Town', 'Echo Park', 'Undertow', 'Satellites', 'Midnight Oil', 'Concrete', 'Slow Burn'];
  const tracks = names.map((n, i) => {
    const al = albums[i % albums.length];
    return { id: 't' + i, uri: 'demo:track:' + i, name: n, artists: al.sub, album: al.name, img: al.img, explicit: i % 3 !== 1, dur: 140000 + ((i * 37919) % 110000) };
  });
  [...albums, ...playlists].forEach((x) => items.set(`${x.kind}:${x.id}`, x));
  // sample recommendations for Smart Shuffle: not in any sample playlist
  const more = ['Outer Ring', 'Half Light', 'Low Tide', 'Static Bloom', 'North Window', 'Long Exposure', 'Quiet Engine', 'Second Sun'].map((n, i) => {
    const al = albums[(i * 5 + 2) % albums.length];
    return { id: 'm' + i, uri: 'demo:more:' + i, name: n, artists: al.sub, album: al.name, img: al.img, explicit: false, dur: 150000 + i * 9000, ars: [{ id: al.sub, name: al.sub }], reason: `More from ${al.sub}` };
  });
  return { albums, playlists, tracks, more };
})();

/* ------------------------------------------------------------------ data */
const cache = {};
const loaders = {
  playlists: async () => (await api('/me/playlists?limit=50')).items.filter(Boolean).map(normPlaylist),
  albums: async () => (await api('/me/albums?limit=50')).items.map((i) => normAlbum(i.album)),
  tracks: async () => (await api('/me/tracks?limit=50')).items.map((i) => normTrack(i.track)).filter(Boolean),
};
function ensure(key) {
  if (state.demo) return Promise.resolve(DEMO[key]);
  if (!cache[key]) cache[key] = loaders[key]().catch((e) => { delete cache[key]; throw e; });
  return cache[key];
}

async function loadDetail(kind, id) {
  if (state.demo) {
    const it = items.get(`${kind}:${id}`);
    const tr = DEMO.tracks.map((t, i) => (kind === 'album' ? { ...t, img: it.img, album: it.name, artists: it.sub } : t)).slice(0, kind === 'album' ? 10 : 16);
    return { it, tracks: tr };
  }
  if (kind === 'album') {
    const a = await api(`/albums/${id}`);
    const it = normAlbum(a);
    return { it: { ...it, sub: `${it.sub} · ${(a.release_date || '').slice(0, 4)} · ${a.total_tracks} songs` }, tracks: a.tracks.items.map((t) => normTrack({ ...t, album: a })).filter(Boolean) };
  }
  const p = await api(`/playlists/${id}`);
  const it = normPlaylist(p);
  const page = p.tracks?.items || p.items?.items || [];
  return { it: { ...it, sub: `${p.owner?.display_name || ''} · ${it.sub}` }, tracks: page.map((x) => normTrack(trackItem(x))).filter(Boolean) };
}

async function doSearch(q) {
  if (state.demo) {
    const m = (s) => s.toLowerCase().includes(q.toLowerCase());
    const artists = [...new Set(DEMO.albums.filter((a) => m(a.sub)).map((a) => a.sub))].map((n, i) => normArtist({ id: 'd' + i, uri: 'demo:artist:' + i, name: n, images: [{ url: DEMO.albums.find((a) => a.sub === n).img }] }));
    return { artists, tracks: DEMO.tracks.filter((t) => m(t.name) || m(t.artists) || m(t.album)), albums: DEMO.albums.filter((a) => m(a.name) || m(a.sub)), playlists: DEMO.playlists.filter((p) => m(p.name)) };
  }
  const r = await api(`/search?${new URLSearchParams({ q, type: 'track,album,playlist,artist', limit: 10 })}`);
  return {
    artists: (r.artists?.items || []).filter(Boolean).map(normArtist),
    tracks: (r.tracks?.items || []).map((t) => normTrack(t)).filter(Boolean),
    albums: (r.albums?.items || []).filter(Boolean).map(normAlbum),
    playlists: (r.playlists?.items || []).filter(Boolean).map(normPlaylist),
  };
}

/* ------------------------------------------------------------------ rendering */
function cardHTML(it, { bold = false, bare = false } = {}) {
  return `<div class="card ${bold ? 'bold' : ''}" data-open="${it.kind}:${esc(it.id)}" title="${bare ? esc(it.name + ' · ' + it.sub) : ''}">
    <div class="cover"><img loading="lazy" src="${esc(it.img)}" alt=""><button class="qplay" data-playctx="${it.kind}:${esc(it.id)}" title="Play">${ICON.play}</button></div>
    ${bare ? '' : `<div class="c-title">${esc(it.name)}</div><div class="c-sub">${esc(it.sub)}</div>`}
  </div>`;
}

function rowsHTML(tracks, { ctx = null, numbered = false, compact = false, limit } = {}) {
  if (!tracks.length) return '<div class="empty">No songs here yet.</div>';
  const k = 'l' + (++listSeq);
  lists.set(k, { tracks, ctx });
  return `<div class="songs ${compact ? 'compact' : ''}">${(limit ? tracks.slice(0, limit) : tracks).map((t, i) => `
    <div class="row" data-list="${k}" data-i="${i}" data-id="${esc(t.id)}">
      ${numbered ? `<div class="num">${i + 1}</div>` : `<div class="r-art"><img loading="lazy" src="${esc(t.img)}" alt=""></div>`}
      <div class="r-name" title="${esc(t.name)}">${esc(t.name)}</div>
      <div class="r-artist" title="${esc(t.album)}">${esc(t.artists)}</div>
      <div class="r-e">${t.explicit ? '<span class="badge">E</span>' : ''}</div>
      <div class="r-dur">${fmt(t.dur)}</div>
    </div>`).join('')}</div>`;
}

const skelGrid = (n) => `<div class="grid">${Array.from({ length: n }, () => '<div><div class="skel cover"></div><div class="skel line"></div><div class="skel line s"></div></div>').join('')}</div>`;
/* While Spotify says "too many requests", show that the page waits, and load it again by
   itself as soon as Adraxz may ask Spotify again. */
let retryT = 0;
function retryWhenFree() {
  if (retryT) return;
  retryT = setTimeout(() => { retryT = 0; render(); syncPlayback(); }, Math.max(500, rate.until - Date.now() + 500));
}
const failHTML = (e, what) => {
  if (e.busy) { retryWhenFree(); return '<div class="empty">Spotify is busy right now. This loads again by itself in a moment.</div>'; }
  return `<div class="empty">Couldn't load ${what}: ${esc(e.message)}</div>`;
};

async function settle(promise, what, fn) {
  try { return fn(await promise); } catch (e) { if (e.auth) throw e; return failHTML(e, what); }
}

const VIEWS = {
  async playlists() {
    const pl = ensure('playlists'), al = ensure('albums');
    return `<h2>Playlists</h2>
      ${await settle(pl, 'playlists', (list) => `<div class="grid">
        <div class="card dj" data-action="dj" title="Your music, introduced by a DJ voice"><div class="cover dj-cover"><span>DJ</span></div><div class="c-title">DJ</div><div class="c-sub">Your music, with a voice</div></div>
        <div class="card create" data-action="create"><div class="cover">${ICON.plus}</div><div class="c-title">Create Playlist</div></div>
        ${list.map((p) => cardHTML(p)).join('')}</div>`)}
      <h2 class="sec">Albums</h2>
      ${await settle(al, 'albums', (list) => (list.length ? `<div class="hrow">${list.map((a) => cardHTML(a, { bare: true })).join('')}</div>` : '<div class="empty">Save albums in Spotify and they show up here.</div>'))}`;
  },
  async albums() {
    const al = ensure('albums'), tr = ensure('tracks');
    return `<h2>Albums</h2>
      ${await settle(al, 'albums', (list) => albumsHTML(list))}
      <h2 class="sec">Songs</h2>
      ${await settle(tr, 'songs', (list) => rowsHTML(list, { compact: true, limit: 8 }))}`;
  },
  async songs() {
    const tr = ensure('tracks');
    return `<h2>Songs</h2>${await settle(tr, 'liked songs', (list) => rowsHTML(list))}`;
  },
  async detail({ kind, id }) {
    const { it, tracks } = await loadDetail(kind, id);
    const k = `${kind}:${id}`;
    return `<button class="back" data-action="back">${ICON.back} Back</button>
      <div class="hero">
        <div class="cover"><img src="${esc(it.img)}" alt=""></div>
        <div><div class="kind">${kind}</div><h1>${esc(it.name)}</h1><div class="hsub">${esc(it.sub)}</div>
          <div class="acts"><button class="pill white" data-playctx="${k}">${ICON.play} Play</button>
          <button class="pill line" data-playctx="${k}" data-shuffle="1">${ICON.shuffle} Shuffle</button></div></div>
      </div>
      ${rowsHTML(tracks, { ctx: it.uri, numbered: kind === 'album', compact: kind === 'album' })}`;
  },
  async search({ q }) {
    const r = await doSearch(q);
    if (!r.tracks.length && !r.albums.length && !r.playlists.length && !r.artists.length) return `<div class="empty">Nothing found for <b>${esc(q)}</b>.</div>`;
    return `${r.artists.length ? `<h2>Artists</h2><div class="shelf">${r.artists.slice(0, 8).map(artistHTML).join('')}</div>` : ''}
      ${r.tracks.length ? `<h2 class="${r.artists.length ? 'sec' : ''}">Songs</h2>${rowsHTML(r.tracks, { limit: 6 })}` : ''}
      ${r.albums.length ? `<h2 class="sec">Albums</h2>${albumsHTML(r.albums)}` : ''}
      ${r.playlists.length ? `<h2 class="sec">Playlists</h2><div class="grid">${r.playlists.map((p) => cardHTML(p)).join('')}</div>` : ''}`;
  },
};

/* ------------------------------------------------------------------ 2.0 pages: home, discover, artists */
const ARROW = '<svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
function normArtist(a) {
  const it = { kind: 'artist', id: a.id, uri: a.uri, name: a.name, sub: 'Artist', img: pickImg(a.images, 300) || fallbackArt(a.id), followers: a.followers?.total, genres: a.genres || [] };
  items.set('artist:' + a.id, it); return it;
}
const ago = (iso) => {
  const d = (Date.now() - Date.parse(iso)) / 864e5;
  if (!(d >= 0)) return '';
  if (d < 45) return 'saved recently';
  if (d < 365) return `saved ${Math.round(d / 30)} months ago`;
  const y = Math.floor(d / 365);
  return `saved ${y === 1 ? 'a year' : y + ' years'} ago`;
};
// more loaders, cached like the library (Spotify only sees each once per session)
Object.assign(loaders, {
  recent: async () => {
    const r = await apiPage('/me/player/recently-played?limit={n}', 50);
    const seen = new Set(), albums = [], order = [];
    for (const i of r.items || []) {
      const a = i.track?.album, ctx = i.context;
      if (ctx?.type === 'playlist') order.push({ type: 'playlist', uri: ctx.uri, key: ctx.uri });
      else if (ctx?.type === 'collection' || /:collection$/.test(ctx?.uri || '')) order.push({ type: 'liked', key: 'liked' });
      else if (a?.id) order.push({ type: 'album', album: normAlbum(a), key: a.id });
      if (a?.id && !seen.has(a.id)) { seen.add(a.id); albums.push(normAlbum(a)); }
    }
    return { albums, order, ids: new Set((r.items || []).map((i) => i.track?.id)) };
  },
  topArtists: async () => (await apiPage('/me/top/artists?limit={n}&time_range=medium_term', 12)).items.map(normArtist),
  topNow: async () => new Set(((await apiPage('/me/top/tracks?limit={n}&time_range=short_term', 50)).items || []).map((t) => t.id)),
  forgotten: async () => {  // the songs you saved longest ago
    const total = (await api('/me/tracks?limit=1')).total || 0;
    const r = await apiPage(`/me/tracks?limit={n}&offset=${Math.max(0, total - 50)}`, 50);
    return (r.items || []).reverse().map((i) => { const t = normTrack(i.track); return t && { ...t, album: ago(i.added_at) }; }).filter(Boolean);
  },
});
// Spotify has lowered some page sizes for developer apps: ask for a smaller page if it says no
async function apiPage(path, big, small = 10) {
  try { return await api(path.replace('{n}', big)); } catch (e) { if (e.status !== 400) throw e; return api(path.replace('{n}', small)); }
}
const ensureFor = (key, fn) => { if (!cache[key]) cache[key] = fn().catch((e) => { delete cache[key]; throw e; }); return cache[key]; };

function tileHTML(it) {
  return `<div class="tile" data-open="${it.kind}:${esc(it.id)}">
    <img loading="lazy" src="${esc(it.img)}" alt="">
    <div class="t-foot"><div><b>${esc(it.name)}</b><small>${esc(it.sub)}</small></div>
      <button class="qplay2" data-playctx="${it.kind}:${esc(it.id)}" title="Play">${ICON.play}</button></div>
  </div>`;
}
const artistHTML = (a) => `<div class="acard" data-open="artist:${esc(a.id)}"><img class="a-img" loading="lazy" src="${esc(a.img)}" alt=""><b>${esc(a.name)}</b><small>Artist</small></div>`;
function albumsHTML(list, empty = 'Save albums in Spotify and they show up here.') {
  if (!list.length) return `<div class="empty">${empty}</div>`;
  if (settings.albumLayout === 'shelf') return `<div class="shelf big">${list.map((a) => cardHTML(a, { bold: true })).join('')}</div>`;
  if (settings.albumLayout === 'list') return `<div class="alist">${list.map((a) => `<div class="arow" data-open="album:${esc(a.id)}"><img loading="lazy" src="${esc(a.img)}" alt=""><div><b>${esc(a.name)}</b><small>${esc(a.sub)}</small></div></div>`).join('')}</div>`;
  return `<div class="grid">${list.map((a) => cardHTML(a, { bold: true })).join('')}</div>`;
}
const secHead = (title, go) => `<div class="sec-head"><h2>${title}</h2>${go ? `<button class="see" data-go="${go}">See all ${ARROW}</button>` : ''}</div>`;
const firstName = () => (state.demo ? 'there' : ((state.me?.display_name || '').trim().split(/\s+/)[0] || 'there'));
function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Late night. Let\u2019s find something to listen to.' : h < 12 ? 'Good morning. Let\u2019s find something to listen to.' : h < 18 ? 'Let\u2019s find something to listen to.' : 'Good evening. Let\u2019s find something to listen to.';
}
function curArt() {
  const it = state.pb?.item;
  return it ? ((it.album ? pickImg(it.album.images, 600) : null) || fallbackArt(it.id)) : null;
}
function updateWelcome() {
  const w = $('#wImg'); if (!w) return;
  const img = curArt() || w.dataset.fallback;
  if (img && w.dataset.src !== img) { w.dataset.src = img; w.style.backgroundImage = `url("${img}")`; }
  const it = state.pb?.item, now = $('#wNow');
  if (now) now.innerHTML = it ? `${EQ} <span>${esc(it.name)} · ${esc((it.artists || []).map((a) => a.name).join(', '))}</span>` : '';
  const h = $('#wName'); if (h) h.textContent = firstName() + '.';
}

Object.assign(VIEWS, {
  async home() {
    const pl = ensure('playlists');
    const rc = state.demo ? Promise.resolve(null) : ensureFor('recent', loaders.recent);
    const fallback = (await pl.catch(() => []))[0]?.img || '';
    const mixTiles = Object.entries(MIXES).map(([k, m]) => `<div class="mix ${k === 'dj' ? 'dj' : ''}" data-mix="${k}" title="${esc(m.title)}"><div><b>${esc(m.name)}</b><small>Made for you</small></div></div>`).join('');
    return `<section class="welcome">
        <div class="w-img" id="wImg" data-fallback="${esc(fallback)}"></div>
        <small>${dayPart()},</small><h1 id="wName">${esc(firstName())}.</h1><p>Let’s find something great to listen to.</p>
        <button class="explore" data-go="search">Explore Music ${ARROW}</button>
      </section>
      ${secHead('Recently Played', 'library')}
      ${await settle(Promise.all([rc, pl.catch(() => []), likedCount()]), 'what you played', ([r, lists, n]) => recentHTML(r, lists, n))}
      ${secHead('Made For You')}
      <div class="mixes">${mixTiles}</div>`;
  },
  async discover() {
    const it = state.pb?.item, artist = it?.artists?.[0];
    if (state.demo) {
      return `${secHead('More from ' + esc(artist?.name || 'Vael'))}<div class="shelf">${DEMO.albums.slice(0, 6).map((a) => cardHTML(a, { bold: true })).join('')}</div>
        ${secHead('Your top artists')}<div class="shelf">${[...new Set(DEMO.albums.map((a) => a.sub))].map((n, i) => artistHTML(normArtist({ id: 'd' + i, uri: 'demo:artist:' + i, name: n, images: [{ url: DEMO.albums[i].img }] }))).join('')}</div>
        ${secHead('Forgotten favourites')}${rowsHTML(DEMO.tracks.slice(8, 14).map((t, i) => ({ ...t, album: `saved ${i + 2} years ago` })))}`;
    }
    const more = artist?.id ? ensureFor('albumsOf:' + artist.id, async () => (await apiPage(`/artists/${artist.id}/albums?include_groups=album,single&limit={n}`, 20)).items.map(normAlbum)) : null;
    const top = ensureFor('topArtists', loaders.topArtists);
    const old = Promise.all([ensureFor('forgotten', loaders.forgotten), ensureFor('topNow', loaders.topNow).catch(() => new Set()), ensureFor('recent', loaders.recent).catch(() => ({ ids: new Set() }))])
      .then(([list, now, rc]) => list.filter((t) => !now.has(t.id) && !rc.ids.has(t.id)));
    const scopeNote = (e) => (e.status === 403 || e.status === 401 ? '<div class="empty">Sign out and in again once (Settings) so Adraxz can see your top artists.</div>' : null);
    return `${more ? `<div class="sec-head"><h2>More from ${esc(artist.name)}</h2><button class="see" data-open="artist:${esc(artist.id)}">Open artist ${ARROW}</button></div>
        ${await settle(more, 'albums', (list) => `<div class="shelf">${list.map((a) => cardHTML(a, { bold: true })).join('')}</div>`)}` : ''}
      ${secHead('Your top artists')}
      ${await top.then((l) => (l.length ? `<div class="shelf">${l.map(artistHTML).join('')}</div>` : '<div class="empty">Listen a little more and your top artists show up here.</div>'), (e) => scopeNote(e) || failHTML(e, 'top artists'))}
      <div class="sec-head"><h2>Forgotten favourites</h2><small>Songs you saved long ago and haven't played lately</small></div>
      ${await old.then((l) => rowsHTML(l.slice(0, 20)), (e) => failHTML(e, 'your older songs'))}`;
  },
  async artist({ id }) {
    let a, albums, songs;
    if (state.demo) {
      a = items.get('artist:' + id) || { kind: 'artist', id, name: 'Vael', img: DEMO.albums[0].img, uri: 'demo:artist:' + id, genres: [] };
      albums = DEMO.albums.filter((x) => x.sub === a.name); if (!albums.length) albums = DEMO.albums.slice(0, 4);
      songs = DEMO.tracks.filter((t) => t.artists === a.name).slice(0, 10);
    } else {
      const [ar, al] = await Promise.all([api(`/artists/${id}`), apiPage(`/artists/${id}/albums?include_groups=album,single&limit={n}`, 40)]);
      a = normArtist(ar);
      albums = al.items.map((x) => ({ ...normAlbum(x), group: x.album_group || x.album_type, year: (x.release_date || '').slice(0, 4) }));
      // popular songs: search for the artist's name and keep their own songs
      const q = await api(`/search?${new URLSearchParams({ q: `artist:"${ar.name}"`, type: 'track', limit: 10 })}`).catch(() => null);
      songs = (q?.tracks?.items || []).filter((t) => (t.artists || []).some((x) => x.id === id)).map((t) => normTrack(t)).filter(Boolean);
    }
    const k = `artist:${id}`;
    const full = albums.filter((x) => x.group !== 'single'), singles = albums.filter((x) => x.group === 'single');
    const facts = [a.followers ? `${a.followers.toLocaleString()} followers` : '', (a.genres || []).slice(0, 3).join(', ')].filter(Boolean).join(' · ');
    return `<button class="back" data-action="back">${ICON.back} Back</button>
      <div class="hero artist">
        <div class="cover"><img src="${esc(a.img)}" alt=""></div>
        <div><div class="kind">Artist</div><h1>${esc(a.name)}</h1><div class="hsub">${esc(facts)}</div>
          <div class="acts"><button class="pill white" data-playctx="${k}">${ICON.play} Play</button>
          <button class="pill line" data-playctx="${k}" data-shuffle="1">${ICON.shuffle} Shuffle</button></div></div>
      </div>
      ${songs.length ? `<h2>Popular</h2>${rowsHTML(songs)}` : ''}
      ${full.length ? `<h2 class="sec">Albums</h2>${albumsHTML(full)}` : ''}
      ${singles.length ? `<h2 class="sec">Singles and EPs</h2><div class="shelf">${singles.map((x) => cardHTML(x)).join('')}</div>` : ''}`;
  },
});

/* Recently Played (albums and playlists you played, Liked Songs too) and Made For You:
   Adraxz's own mixes, since Spotify keeps its made-for-you playlists from other apps */
const dayPart = () => { const h = new Date().getHours(); return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; };
const HEART = '<svg viewBox="0 0 24 24"><path d="M12 20.5s-7.5-4.6-9.2-9.4C1.6 7.6 3.9 4.5 7.3 4.5c2 0 3.6 1.1 4.7 2.7 1.1-1.6 2.7-2.7 4.7-2.7 3.4 0 5.7 3.1 4.5 6.6-1.7 4.8-9.2 9.4-9.2 9.4z"/></svg>';
function likedCount() {
  if (state.demo) return Promise.resolve(DEMO.tracks.length);
  return ensureFor('likedTotal', async () => (await api('/me/tracks?limit=1')).total || 0).catch(() => null);
}
const likedCard = (n) => `<div class="card bold" data-liked="1"><div class="cover liked-cover">${HEART}</div><div class="c-title">Liked Songs</div><div class="c-sub">Playlist${n != null ? ` • ${n.toLocaleString()} songs` : ''}</div></div>`;
function recentHTML(r, lists, n) {
  const kind = (it) => ({ ...it, sub: it.kind === 'album' ? `Album • ${it.sub}` : `Playlist • ${it.sub}` });
  const cards = [];
  if (!r) cards.push(likedCard(n), ...DEMO.albums.slice(0, 3).map((a) => cardHTML(kind(a), { bold: true })), ...DEMO.playlists.slice(0, 2).map((p) => cardHTML(kind(p), { bold: true })));
  else {
    const seen = new Set();
    for (const e of r.order) {
      if (seen.has(e.key)) continue;
      if (e.type === 'liked') { seen.add(e.key); cards.push(likedCard(n)); continue; }
      const it = e.type === 'playlist' ? lists.find((p) => p.uri === e.uri) : e.album;
      if (!it) continue;
      seen.add(e.key); cards.push(cardHTML(kind(it), { bold: true }));
    }
  }
  return cards.length ? `<div class="shelf rp">${cards.slice(0, 12).join('')}</div>` : '<div class="empty">Play something and it shows up here.</div>';
}

const bigTrack = (t) => { const n = normTrack(t); return n && { ...n, big: pickImg(t.album?.images, 300) || n.img }; };
const demoMix = (from, n) => DEMO.tracks.slice(from, from + n).map((t) => ({ ...t, big: t.img }));
const MIXES = {
  dj: { name: 'DJ', title: 'Your music, introduced by a DJ voice' },
  repeat: { name: 'On Repeat', title: 'What you’ve played most lately',
    load: () => (state.demo ? Promise.resolve(demoMix(0, 12)) : ensureFor('mixRepeat', async () => (await apiPage('/me/top/tracks?limit={n}&time_range=short_term', 50)).items.map(bigTrack).filter(Boolean))) },
  capsule: { name: 'Time Capsule', title: 'Your all-time favourites',
    load: () => (state.demo ? Promise.resolve(demoMix(6, 12)) : ensureFor('mixCapsule', async () => (await apiPage('/me/top/tracks?limit={n}&time_range=long_term', 50)).items.map(bigTrack).filter(Boolean))) },
  forgotten: { name: 'Forgotten Favourites', title: 'Songs you saved long ago',
    load: () => (state.demo ? Promise.resolve(demoMix(10, 10)) : ensureFor('forgotten', loaders.forgotten)) },
  artist: { name: 'Your Top Artist', title: 'A mix of the artist you play most',
    load: () => (state.demo ? Promise.resolve([{ ...DEMO.albums[0], kind: 'artist', name: DEMO.albums[0].sub, big: DEMO.albums[0].img, artist: true }])
      : ensureFor('topArtists', loaders.topArtists).then((l) => l.slice(0, 1).map((a) => ({ ...a, big: a.img, artist: true })))) },
};
// fill in the tiles' pictures (and the top artist's name) once their songs are known
function fillMixes() {
  document.querySelectorAll('[data-mix]').forEach((el) => {
    const m = MIXES[el.dataset.mix];
    if (!m.load) return;
    m.load().then((l) => {
      const first = l.find((t) => t.big);
      if (first) el.style.backgroundImage = `url("${first.big}")`;
      if (el.dataset.mix === 'artist' && l[0]) el.querySelector('b').textContent = `${l[0].name} Mix`;
    }, () => {});
  });
}
async function playMix(key) {
  if (key === 'dj') return djStart();
  const m = MIXES[key];
  let list;
  try { list = await m.load(); } catch (e) { return handleErr(e); }
  if (!list.length) return toast('Listen a little more and this mix fills up');
  if (list[0].artist) { items.set('artist:' + list[0].id, list[0]); return playCtx('artist:' + list[0].id); }
  toast(`Playing ${m.name}`);
  if (state.demo) { demo.queue = list; demo.idx = 0; return startDemo(list[0]); }
  optimisticTrack(list[0])(); renderPlayer();
  control('/me/player/play', 'PUT', { uris: list.slice(0, 100).map((t) => t.uri) });
}

/* the sidebar's playlist list */
async function renderSidePl() {
  const box = $('#sidePl');
  let list;
  try { list = await ensure('playlists'); } catch { return; }
  const open = state.view?.name === 'detail' ? `${state.view.kind}:${state.view.id}` : state.view?.name === 'library' && state.lib === 'songs' ? 'liked' : '';
  const html = `<button data-liked="1" class="${open === 'liked' ? 'on' : ''}" title="Liked Songs"><span class="liked-ic">${HEART}</span><span>Liked Songs</span></button>` +
    list.map((p) => `<button data-open="playlist:${esc(p.id)}" class="${open === 'playlist:' + p.id ? 'on' : ''}" title="${esc(p.name)}"><img loading="lazy" src="${esc(p.img)}" alt=""><span>${esc(p.name)}</span></button>`).join('');
  if (box.dataset.html !== html) { box.dataset.html = html; box.innerHTML = html; }
}

Object.assign(VIEWS, {
  async library() {
    const sub = state.lib;
    const inner = (await VIEWS[sub]()).replace(/^\s*<h2>[^<]*<\/h2>/, '');
    return `<h2>Your Library</h2><div class="chips">${['playlists', 'albums', 'songs'].map((k) => `<button data-lib="${k}" class="${k === sub ? 'on' : ''}">${k[0].toUpperCase() + k.slice(1)}</button>`).join('')}</div>${inner}`;
  },
});
const searchFor = VIEWS.search;
VIEWS.search = async (v) => (v.q ? searchFor(v) : `<h2>Explore</h2>${await VIEWS.discover()}`.replace('<h2>Explore</h2><div class="sec-head">', '<h2>Explore</h2><div class="sec-head" style="margin-top:4px">'));

let renderToken = 0;
async function render() {
  const tok = ++renderToken;
  const el = $('#content');
  lists.clear();
  const skel = setTimeout(() => { if (tok === renderToken) el.innerHTML = `<div style="height:58px"></div>${skelGrid(8)}`; }, 150);
  try {
    const html = await VIEWS[state.view.name](state.view);
    if (tok !== renderToken) return;
    el.innerHTML = `<div class="view">${html}</div>`;
    markPlaying();
    if (state.view.name === 'home') { updateWelcome(); fillMixes(); }
    if (state.view.name === 'detail' || state.view.name === 'artist') flipHero();
  } catch (e) {
    if (tok !== renderToken) return;
    el.innerHTML = failHTML(e, 'this page');
  } finally { clearTimeout(skel); }
  renderSidePl();
}

function go(view, { keepScroll } = {}) {
  if (['playlists', 'albums', 'songs'].includes(view.name)) view = { name: 'library', sub: view.name };  // the library's three parts
  if (view.name === 'discover') view = { name: 'search' };
  if (view.name === 'library') { state.lib = view.sub || state.lib || 'playlists'; store.set('lib', state.lib); }
  if (['home', 'search', 'library', 'diagnosis'].includes(view.name)) { state.tab = view.name; store.set('tab', ['search', 'diagnosis'].includes(view.name) ? 'home' : view.name); store.set('v2', 1); }
  state.view = view;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === state.tab));
  if (!keepScroll) $('#content').scrollTop = 0;
  render();
}

const EQ = '<span class="eq"><i></i><i></i><i></i></span>';
function markPlaying() {
  const it = state.pb?.item;
  // Spotify may play a regional copy of a song: its linked_from id is the one in your playlist
  const ids = new Set([it?.id, it?.linked_from?.id].filter(Boolean));
  document.querySelectorAll('.row').forEach((r) => {
    const on = ids.has(r.dataset.id);
    if (r.classList.contains('playing') === on && r.dataset.marked) return;
    r.dataset.marked = '1';
    r.classList.toggle('playing', on);
    const num = r.querySelector('.num');
    if (num) num.innerHTML = on ? EQ : String(+r.dataset.i + 1);
    const art = r.querySelector('.r-art');
    if (art) { art.querySelector('.eq')?.remove(); if (on) art.insertAdjacentHTML('beforeend', EQ); }
  });
}

/* ------------------------------------------------------------------ player */
const P = {
  art: $('#pArt'), title: $('#pTitle'), artist: $('#pArtist'), like: $('#pLike'), pos: $('#pPos'), dur: $('#pDur'),
  seek: $('#pSeek'), vol: $('#pVol'), play: $('#pPlay'), prev: $('#pPrev'), next: $('#pNext'),
  shuffle: $('#pShuffle'), repeat: $('#pRepeat'), mute: $('#pMute'), devices: $('#pDevices'),
};

function setSlider(el, f) {
  const pct = Math.min(1, Math.max(0, f || 0)) * 100 + '%';
  el.querySelector('.fill').style.width = pct;
  el.querySelector('.knob').style.left = pct;
}
function makeSlider(el, { onInput, onCommit }) {
  const st = { active: false };
  const frac = (e) => { const r = el.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
  el.addEventListener('pointerdown', (e) => { st.active = true; el.classList.add('drag'); el.setPointerCapture(e.pointerId); setSlider(el, frac(e)); onInput?.(frac(e)); });
  el.addEventListener('pointermove', (e) => { if (st.active) { setSlider(el, frac(e)); onInput?.(frac(e)); } });
  const end = (e) => { if (!st.active) return; st.active = false; el.classList.remove('drag'); onCommit(frac(e)); };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', () => { st.active = false; el.classList.remove('drag'); });
  return st;
}

const curPos = () => {
  const pb = state.pb; if (!pb?.item) return 0;
  return Math.min(pb.item.duration_ms, (pb.progress_ms || 0) + (pb.is_playing ? performance.now() - state.pbAt : 0));
};

function setPlayback(pb) {
  // Spotify reports the old volume for a few seconds after a change: keep showing yours
  if (pb?.device && Date.now() < volHold.until) {
    if (Math.abs((pb.device.volume_percent ?? volHold.v) - volHold.v) <= 1) volHold.until = 0;
    else pb.device.volume_percent = volHold.v;
  }
  listenStep();  // count what played until now, before it changes
  const prevId = state.pb?.item?.id;
  state.pb = pb && pb.item ? pb : (pb && pb.device ? { ...pb, item: null } : null);
  state.pbAt = performance.now();
  const id = state.pb?.item?.id;
  if (id && id !== prevId) checkLiked(id);
  renderPlayer();
}

/* Blurred cover backgrounds: blur a tiny copy of the cover once per song and let it
   stretch, instead of a live 80-90 px CSS blur that the CPU redraws on every frame
   (Adraxz renders without the GPU to save memory). Falls back to the CSS blur. */
const blurCache = new Map();
function blurredArt(url, extra) {
  const key = url + '|' + extra;
  if (!blurCache.has(key)) {
    if (blurCache.size > 40) blurCache.delete(blurCache.keys().next().value);
    blurCache.set(key, new Promise((res) => {
      const im = new Image();
      im.crossOrigin = 'anonymous';
      im.onload = () => {
        try {
          const c = document.createElement('canvas'); c.width = c.height = 48;
          const x = c.getContext('2d');
          x.filter = `blur(3px) ${extra}`;
          x.drawImage(im, -6, -6, 60, 60);
          res(c.toDataURL('image/jpeg', 0.9));
        } catch { res(null); }  // image without CORS: canvas can't read it
      };
      im.onerror = () => res(null);
      im.src = url;
    }));
  }
  return blurCache.get(key);
}
async function setBlurBg(el, url, extra) {
  el.dataset.src = url;
  const data = await blurredArt(url, extra);
  if (el.dataset.src !== url) return;  // the song changed meanwhile
  el.classList.toggle('pre', !!data);
  el.style.backgroundImage = `url("${data || url}")`;
}

function renderPlayer() {
  const pb = state.pb, it = pb?.item;
  document.body.classList.toggle('no-player', !it);
  document.body.classList.toggle('paused', !pb?.is_playing);
  pushWidget();
  pushDiscord();
  pushDJ();
  smartStep();
  if (!it) { $('#glow').classList.remove('on'); $('#glow2').classList.remove('on'); if (npOpen) closeNP(); return; }
  const img = (it.album ? pickImg(it.album.images, 600) : pickImg(it.images, 600)) || fallbackArt(it.id);
  seedWave(it);
  if (P.art.dataset.src !== img) {
    const first = !P.art.dataset.src;
    P.art.dataset.src = img;
    setAtmo(img);
    artColors(img).then((c) => { if (P.art.dataset.src === img) { palette.art = c; applyPalette(); } });
    if (!first) signature(img);
    updateWelcome();
    P.art.classList.add('swap');
    const pre = new Image();
    pre.onload = pre.onerror = () => { if (P.art.dataset.src === img) { P.art.src = img; P.art.classList.remove('swap'); } };
    pre.src = img;
  }
  P.title.textContent = it.name;
  P.artist.textContent = it.artists ? it.artists.map((a) => a.name).join(', ') : (it.show?.name || '');
  if (state.view?.name === 'home') updateWelcome();
  P.shuffle.classList.toggle('on', !!pb.shuffle_state);
  P.repeat.classList.toggle('on', pb.repeat_state && pb.repeat_state !== 'off');
  P.repeat.classList.toggle('track', pb.repeat_state === 'track');
  P.like.classList.toggle('on', state.liked);
  const vol = pb.device?.volume_percent ?? 50;
  if (!volDrag.active) setSlider(P.vol, vol / 100);
  P.mute.classList.toggle('muted', vol === 0);
  P.devices.title = pb.device ? `Playing on ${pb.device.name}` : 'Devices';
  P.dur.textContent = fmt(it.duration_ms);
  if (npOpen) syncNP(img);
  tick();
  markPlaying();
}

let endSyncAt = 0;
function tick() {
  const pb = state.pb; if (!pb?.item) return;
  smartTick();
  const pos = curPos();
  if (!seekDrag.active) { setSlider(P.seek, pos / pb.item.duration_ms); P.pos.textContent = fmt(pos); }
  if (pb.is_playing && pos >= pb.item.duration_ms && Date.now() - endSyncAt > 1500) {
    endSyncAt = Date.now();
    if (state.demo) demoAdvance(1); else setTimeout(syncPlayback, 700);
  }
}

const seekDrag = makeSlider(P.seek, {
  onInput: (f) => { P.pos.textContent = fmt(f * (state.pb?.item?.duration_ms || 0)); },
  onCommit: (f) => {
    const ms = Math.round(f * (state.pb?.item?.duration_ms || 0));
    control(`/me/player/seek?position_ms=${ms}`, 'PUT', null, () => { state.pb.progress_ms = ms; state.pbAt = performance.now(); });
  },
});
const onMono = () => !!web.id && state.pb?.device?.id === web.id;
const volDrag = makeSlider(P.vol, {
  // on Adraxz's own player the volume follows your finger; other devices get it when you let go
  onInput: (f) => { if (onMono()) web.player.setVolume(f).catch(() => {}); },
  onCommit: (f) => setVolume(Math.round(f * 100)),
});

let lastVol = 60;
const volHold = { v: 0, until: 0 };
let volT;
function setVolume(v) {
  if (v > 0) lastVol = v;
  store.set('lastVolume', v);
  volHold.v = v; volHold.until = Date.now() + 6000;
  if (state.pb?.device) state.pb.device.volume_percent = v;
  renderPlayer();
  if (state.demo) return;
  if (onMono()) web.player.setVolume(v / 100).catch(() => {});
  // one request after you stop changing it, instead of one per step
  clearTimeout(volT);
  volT = setTimeout(() => withDevice((dev) => api(`/me/player/volume?volume_percent=${v}` + (dev ? '&device_id=' + dev : ''), { method: 'PUT' })), 250);
}

let syncing = false, lastSyncAt = 0;
async function syncPlayback() {
  if (state.demo || syncing || Date.now() < rate.until) return;
  syncing = true; lastSyncAt = Date.now();
  try { setPlayback(await api('/me/player?additional_types=episode')); } catch (e) { if (e.auth) return; }
  finally { syncing = false; }
}
/* How often to ask Spotify what's playing. Adraxz's own player reports every change by itself
   (and each one triggers a check), so then a check every 9 s is enough. */
function syncEvery() {
  if (!document.hidden) return onMono() ? 9000 : 3000;
  if (settings.widget || settings.discord) return onMono() ? 9000 : 6000;  // the mini player and Discord need updates while minimized
  return Infinity;
}

/* commands --------------------------------------------------------- */
let syncT;
async function control(path, method, body, optimistic) {
  if (optimistic && state.pb) { optimistic(); state.pbAt = performance.now(); renderPlayer(); }
  if (state.demo) return;
  await withDevice((dev) => api(path + (dev ? (path.includes('?') ? '&' : '?') + 'device_id=' + dev : ''), { method, body }));
  clearTimeout(syncT); syncT = setTimeout(syncPlayback, 700);
}

async function withDevice(fn) {
  try {
    return await fn(null);
  } catch (e) {
    if (e.status === 404 || e.reason === 'NO_ACTIVE_DEVICE') {
      let dev = await findDevice();
      if (!dev && settings.builtin && web.state === 'reconnect') {
        toast('Reconnect Spotify once so Adraxz can play music itself'); openSettings(); return;
      }
      if (!dev && settings.autoLaunch && host()) {
        toast('Starting Spotify in the background...');
        host().launch_spotify();
        dev = await waitForDevice(25000);
      }
      if (!dev) { toast('No Spotify device found. Open Spotify on any device.'); return; }
      try { return await fn(dev.id); } catch (e2) { return handleErr(e2); }
    }
    return handleErr(e);
  }
}
function handleErr(e) {
  if (e.auth) return;
  if (e.status === 429) {  // say it once, and don't ask Spotify again right away
    if (Date.now() - rate.told > 15000) { rate.told = Date.now(); toast(busyText()); }
    return;
  }
  if (e.status === 403) toast(/premium/i.test(e.message + e.reason) ? 'Playback control needs Spotify Premium' : e.message);
  else toast(e.message);
  syncPlayback();
}
async function getDevices() { return state.demo ? demoDevices : ((await api('/me/player/devices'))?.devices || []); }
async function findDevice() {
  const d = (await getDevices().catch(() => [])).filter((x) => !x.is_restricted);
  const active = d.find((x) => x.is_active);
  if (active) return active;
  if (settings.builtin && !state.demo) {
    const id = web.id || await startWebPlayer();
    if (id) return { id, name: 'Adraxz', type: 'Computer' };
  }
  return d.find((x) => x.type === 'Computer') || d[0] || null;
}
async function waitForDevice(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { await sleep(1500); const d = await findDevice(); if (d) return d; }
  return null;
}

const asItem = (t) => ({ id: t.id, uri: t.uri, name: t.name, artists: t.artists.split(', ').map((name) => ({ name })), album: { images: [{ url: t.img }] }, duration_ms: t.dur });
function optimisticTrack(t, ctx) {
  return () => { if (!ctx) smart.ctx = null; state.pb = { ...(state.pb || { device: { volume_percent: 60 }, shuffle_state: false, repeat_state: 'off' }), item: asItem(t), context: ctx ? { uri: ctx } : null, optimistic: true, progress_ms: 0, is_playing: true }; state.pbAt = performance.now(); };
}

function playFromList(key, i) {
  const L = lists.get(key); if (!L) return;
  const t = L.tracks[i];
  if (state.demo) { demo.queue = L.tracks; demo.idx = i; return startDemo(t); }
  const body = L.ctx ? { context_uri: L.ctx, offset: { uri: t.uri } } : { uris: L.tracks.slice(i, i + 100).map((x) => x.uri) };
  optimisticTrack(t, L.ctx)();
  renderPlayer();
  control('/me/player/play', 'PUT', body);
}

async function playCtx(key, shuffle) {
  const it = items.get(key); if (!it) return;
  if (state.demo) {
    const { tracks } = await loadDetail(it.kind, it.id);
    demo.queue = tracks; demo.idx = shuffle ? Math.floor(Math.random() * tracks.length) : 0;
    if (shuffle && state.pb) state.pb.shuffle_state = true;
    return startDemo(tracks[demo.idx]);
  }
  if (shuffle) await control('/me/player/shuffle?state=true', 'PUT');
  control('/me/player/play', 'PUT', { context_uri: it.uri });
  toast(`Playing ${it.name}`);
}

const cmd = {
  toggle() {
    if (!state.pb?.item) return;
    if (state.pb.is_playing) control('/me/player/pause', 'PUT', null, () => { state.pb.progress_ms = curPos(); state.pb.is_playing = false; });
    else control('/me/player/play', 'PUT', null, () => { state.pb.is_playing = true; });
  },
  async next() {
    if (state.demo) return demoAdvance(1);
    if (smartDue()) await smartPush();
    control('/me/player/next', 'POST');
  },
  prev() {
    if (state.demo) return curPos() > 3000 ? (state.pb.progress_ms = 0, state.pbAt = performance.now(), renderPlayer()) : demoAdvance(-1);
    control('/me/player/previous', 'POST');
  },
  shuffle() {  // off, shuffle, Smart Shuffle, off
    const on = !!state.pb?.shuffle_state;
    if (on && !smart.on && !DJ.on) { smartStart(); return renderPlayer(); }
    if (on && DJ.on) toast('Smart Shuffle is for your own music. The DJ already mixes it');
    smartStop();
    smart.grace = Date.now() + 5000;  // Spotify may report the old setting for a moment
    control(`/me/player/shuffle?state=${!on}`, 'PUT', null, () => { state.pb.shuffle_state = !on; });
  },
  repeat() {
    const order = ['off', 'context', 'track'];
    const s = order[(order.indexOf(state.pb?.repeat_state || 'off') + 1) % 3];
    control(`/me/player/repeat?state=${s}`, 'PUT', null, () => { state.pb.repeat_state = s; });
  },
  mute() { const v = state.pb?.device?.volume_percent ?? 50; setVolume(v > 0 ? 0 : lastVol || 50); },
};

/* DJ ---------------------------------------------------------------------
   Spotify's own DJ isn't open to other apps, so Adraxz has its own: a mix of your music in
   short sets (on repeat lately, an artist spotlight, a year to go back to, songs you haven't
   played in a while, all-time favourites), and a voice that introduces each set while the
   music gets quieter. The voice is Windows' own (offline); Spotify only sees one play
   request. Click the DJ button while it plays to switch to the next set. */
const DJ = { on: false, plan: [], sets: [], setOf: [], index: new Map(), spoken: -1, cur: 0, startedAt: 0, ducked: false };
const djKey = (t) => t.uri || t.id;

function djTrack(t) {  // a Spotify track as the DJ needs it
  if (!t || !t.uri || t.is_local || (t.type && t.type !== 'track')) return null;
  const names = (t.artists || []).map((a) => a.name);
  return { id: t.id, uri: t.uri, name: t.name, artist: names[0] || '', artists: names.join(', '), year: parseInt(t.album?.release_date, 10) || 0,
    album: t.album?.name || '', img: pickImg(t.album?.images, 300) || fallbackArt(t.id), dur: t.duration_ms, explicit: !!t.explicit };
}

async function djPools() {
  if (state.demo) {
    const all = DEMO.tracks.map((t, i) => ({ ...t, artist: t.artists.split(', ')[0], year: 2008 + ((i * 7) % 17) }));
    return { short: all.slice(0, 9), long: all.slice(5), liked: all, played: all.slice(0, 3) };
  }
  let missing = false;
  const get = async (path) => {
    try { return await api(path); } catch (e) {
      if (e.status === 429 || e.auth) throw e;
      if (e.status === 403 || e.status === 401) missing = true;  // signed in before the DJ needed these
      return null;
    }
  };
  const [s, l, r, lk] = await Promise.all([
    get('/me/top/tracks?time_range=short_term&limit=50'), get('/me/top/tracks?time_range=long_term&limit=50'),
    get('/me/player/recently-played?limit=50'), get('/me/tracks?limit=50')]);
  const list = (x, f = (i) => i) => (x?.items || []).map((i) => djTrack(f(i))).filter(Boolean);
  return { short: list(s), long: list(l), played: list(r, (i) => i.track), liked: list(lk, (i) => i.track), missing };
}

function djPlan(p) {
  const used = new Set(), sets = [];
  const mix = (a) => a.map((x) => [Math.random(), x]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  const take = (list, n) => { const out = []; for (const t of list) { if (out.length >= n) break; if (!used.has(djKey(t))) { used.add(djKey(t)); out.push(t); } } return out; };
  const pick = (...a) => a[Math.floor(Math.random() * a.length)];
  const recent = new Set([...p.played, ...p.short].map(djKey));
  const year = new Date().getFullYear();
  const everything = [...p.short, ...p.long, ...p.liked];
  const add = (label, tracks, intro) => { if (tracks.length >= 2) sets.push({ label, tracks, intro: intro(tracks[0]) }); };

  const kinds = {
    repeat: () => add('On repeat', take(mix(p.short.length ? p.short : p.liked), 5), (t) => pick(
      `Let's start with what you've had on repeat lately. Here's ${t.name}, by ${t.artist}.`,
      `First up, a few songs you can't stop playing right now. Starting with ${t.name}.`)),
    artist: () => {
      const count = {};
      everything.forEach((t) => { if (!used.has(djKey(t))) count[t.artist] = (count[t.artist] || 0) + 1; });
      const best = mix(Object.entries(count).filter(([a, n]) => a && n >= 3)).sort((x, y) => y[1] - x[1])[0];
      if (!best) return;
      const a = best[0];
      add(a, take(mix(everything.filter((t) => t.artist === a)), 4), (t) => pick(
        `You clearly can't get enough of ${a}. Here's a little run of them, starting with ${t.name}.`,
        `Let's spend some time with ${a}. This is ${t.name}.`));
    },
    throwback: () => {
      const old = everything.filter((t) => t.year && t.year <= year - 4 && !used.has(djKey(t)));
      const byYear = {};
      old.forEach((t) => { (byYear[t.year] ||= []).push(t); });
      const y = mix(Object.keys(byYear).filter((k) => byYear[k].length >= 2))[0];
      if (y) add(`Back to ${y}`, take(mix(byYear[y]), 4), (t) => pick(
        `Let's go back to ${y}. Remember this one? ${t.name}, by ${t.artist}.`,
        `Time for a throwback to ${y}. Here's ${t.name}.`));
      else add('Throwbacks', take(mix(old), 4), (t) => `Time for some throwbacks. Here's ${t.name}, by ${t.artist}.`);
    },
    rediscover: () => add('Rediscover', take(mix([...p.liked, ...p.long].filter((t) => !recent.has(djKey(t)))), 4), (t) => pick(
      `Here's something you haven't played in a while. ${t.name}, by ${t.artist}.`,
      `Let's dig up an old favourite you might have forgotten. This is ${t.name}.`)),
    alltime: () => add('All-time favourites', take(mix(p.long.length ? p.long : p.liked), 5), (t) => pick(
      `And now, some of your all-time favourites. Starting with ${t.name}, by ${t.artist}.`,
      `These are the songs you always come back to. Here's ${t.name}.`)),
  };
  kinds.repeat();
  for (let round = 0; round < 3; round++) mix(['artist', 'throwback', 'rediscover', 'alltime']).forEach((k) => kinds[k]());
  const h = new Date().getHours();
  if (sets[0]) sets[0].intro = `${h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'}! I'm your Adraxz DJ. ${sets[0].intro}`;
  return sets;
}

function djVoice() {
  const voices = speechSynthesis.getVoices();
  return voices.find((v) => v.name === settings.djVoiceName) || voices.find((v) => /Mark/.test(v.name)) ||
    voices.find((v) => /^en/i.test(v.lang)) || voices[0] || null;
}
function djDuck(on) {
  if (!onMono() || DJ.ducked === on) return;
  DJ.ducked = on;
  const v = (state.pb?.device?.volume_percent ?? 60) / 100;
  web.player.setVolume(on ? v * 0.3 : v).catch(() => {});  // Adraxz's own player: no request to Spotify
}
let djSayT;
function djSpeak(text) {
  for (const el of [$('#djSay'), $('#npDjSay')]) { el.textContent = text; el.classList.add('show'); }
  clearTimeout(djSayT);
  djSayT = setTimeout(() => { for (const el of [$('#djSay'), $('#npDjSay')]) el.classList.remove('show'); }, Math.max(6000, text.length * 75));
  if (settings.djVoice === false || !('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const v = djVoice(); if (v) { u.voice = v; u.lang = v.lang; }
  u.rate = 1.03;
  u.onstart = () => djDuck(true);
  u.onend = u.onerror = () => djDuck(false);
  speechSynthesis.speak(u);
}

async function djStart() {
  toast('Your DJ is getting ready\u2026');
  let pools;
  try { pools = await djPools(); } catch (e) { return handleErr(e); }
  const sets = djPlan(pools);
  if (!sets.length) return toast('Your DJ needs more music: save some songs in Spotify first.');
  if (pools.missing) setTimeout(() => toast('Sign out and in again once (Settings) so your DJ can use your most-played songs'), 4000);
  DJ.sets = sets; DJ.plan = []; DJ.setOf = []; DJ.index = new Map();
  sets.forEach((s, i) => { s.start = DJ.plan.length; s.tracks.forEach((t) => { DJ.index.set(djKey(t), DJ.plan.length); DJ.plan.push(t); DJ.setOf.push(i); }); });
  DJ.on = true; DJ.spoken = -1; DJ.cur = 0; DJ.startedAt = Date.now();
  djPlayFrom(0);
}
function djPlayFrom(i) {
  const t = DJ.plan[i];
  if (state.demo) { demo.queue = DJ.plan; demo.idx = i; startDemo(t); return; }
  optimisticTrack(t)(); renderPlayer();
  control('/me/player/play', 'PUT', { uris: DJ.plan.slice(i, i + 100).map((x) => x.uri) });
}
function djSwitch() {  // Spotify's "switch it up": on to the next set, or a fresh mix after the last
  if (!DJ.on) return djStart();
  const next = DJ.sets[DJ.cur + 1];
  if (!next) return djStart();
  DJ.startedAt = Date.now();
  djPlayFrom(next.start);
}
function djStop() {
  DJ.on = false; DJ.spoken = -1;
  try { speechSynthesis.cancel(); } catch { /* none */ }
  djDuck(false);
  renderDJ();
}
function pushDJ() {  // on every player update
  if (DJ.on) {
    const it = state.pb?.item;
    const i = it ? DJ.index.get(djKey(it)) : undefined;
    if (i === undefined) {
      if (it && Date.now() - DJ.startedAt > 15000) djStop();  // you played something else: the DJ steps back
    } else {
      DJ.cur = DJ.setOf[i];
      const s = DJ.sets[DJ.cur];
      if (DJ.spoken !== DJ.cur && i === s.start) { DJ.spoken = DJ.cur; djSpeak(s.intro); }
      else if (DJ.spoken !== DJ.cur) DJ.spoken = DJ.cur;  // skipped into the middle of a set: no speech
    }
  }
  renderDJ();
}
function renderDJ() {
  const label = DJ.on ? (DJ.sets[DJ.cur]?.label || '') : '';
  NP.el.classList.toggle('dj-on', DJ.on);
  for (const id of ['djPill', 'npDjPill']) {
    const b = $('#' + id);
    b.hidden = !DJ.on;
    b.querySelector('.dj-set').textContent = label;
  }
}

/* mini player --------------------------------------------------------
   A separate always-on-top window (widget.html). It has no login of its own:
   this page sends it the player state and carries out its button presses. */
let widgetLast = '', widgetAt = 0;
async function pushWidget(force) {
  if (!settings.widget || !host()) return;
  const pb = state.pb, it = pb?.item;
  const img = it ? ((it.album ? pickImg(it.album.images, 300) : pickImg(it.images, 300)) || fallbackArt(it.id)) : '';
  const s = it ? {
    has: true, title: it.name, img,
    artist: it.artists ? it.artists.map((a) => a.name).join(', ') : (it.show?.name || ''),
    playing: !!pb.is_playing, duration: it.duration_ms, shuffle: !!pb.shuffle_state, repeat: pb.repeat_state || 'off',
    smart: smart.on, liked: !!state.liked, volume: pb.device?.volume_percent ?? 50,
    glow: await blurredArt(img, 'saturate(140%)'),
  } : { has: false };
  const key = JSON.stringify(s);
  if (!force && key === widgetLast && Date.now() - widgetAt < 2500) return;
  widgetLast = key; widgetAt = Date.now();
  s.progress = it ? curPos() : 0;
  try { host().widget_update(s); } catch { /* window closing */ }
}
// button presses from the mini player (through Python)
window.widgetCmd = (name, arg) => {
  if (name === 'ready') return pushWidget(true);
  if (name === 'like') return toggleLike();
  if (name === 'seek') {
    const ms = Math.round(arg * (state.pb?.item?.duration_ms || 0));
    return control(`/me/player/seek?position_ms=${ms}`, 'PUT', null, () => { state.pb.progress_ms = ms; state.pbAt = performance.now(); });
  }
  if (name === 'volume') return setVolume(arg);
  if (name === 'volumeLive') { if (onMono()) web.player.setVolume(arg).catch(() => {}); return; }
  if (name === 'hidden') { settings.widget = false; saveSettings(); if (!$('#settings').hidden) renderSettings(); return; }
  cmd[name]?.();
};

/* Discord status -----------------------------------------------------
   Python passes this to the Discord app on this PC ("Listening to Adraxz"). */
let discordLast = '';
function pushDiscord(force) {
  if (!host()?.discord_update) return;
  const pb = state.pb, it = pb?.item;
  let a = null;
  if (it && pb.is_playing && !state.demo) {
    const start = Date.now() - curPos();
    const album = it.album || null;
    a = {
      type: 2,  // "Listening to"
      details: it.name,
      state: it.artists ? it.artists.map((x) => x.name).join(', ') : (it.show?.name || ''),
      timestamps: { start, end: start + it.duration_ms },
      assets: {
        large_image: (album ? pickImg(album.images, 300) : pickImg(it.images, 300)) || 'adraxz',
        large_text: album?.name || it.show?.name || 'Adraxz',
        small_image: 'adraxz', small_text: 'Adraxz',
      },
    };
    const url = it.external_urls?.spotify;
    if (url) a.buttons = [{ label: 'Play on Spotify', url }];
  }
  // seeking moves the start time; a few seconds of drift is not worth a message
  const key = a ? [a.details, a.state, Math.round(a.timestamps.start / 4000)].join('|') : '';
  if (!force && key === discordLast) return;
  discordLast = key;
  try { host().discord_update(a); } catch { /* window closing */ }
}

/* liked songs ------------------------------------------------------- */
async function checkLiked(id) {
  state.liked = false;
  if (state.demo) { state.liked = demo.liked.has(id); return renderPlayer(); }
  try { state.liked = !!(await api(`/me/tracks/contains?ids=${id}`))?.[0]; } catch {
    try { state.liked = !!(await api(`/me/library/contains?uris=spotify:track:${id}`))?.[0]; } catch { /* unsupported */ }
  }
  if (state.pb?.item?.id === id) renderPlayer();
}
async function toggleLike() {
  const it = state.pb?.item; if (!it) return;
  const on = !state.liked;
  state.liked = on; renderPlayer();
  if (state.demo) { on ? demo.liked.add(it.id) : demo.liked.delete(it.id); return; }
  try { await api(`/me/tracks?ids=${it.id}`, { method: on ? 'PUT' : 'DELETE' }); } catch {
    try { await api(`/me/library?uris=spotify:track:${it.id}`, { method: on ? 'PUT' : 'DELETE' }); } catch (e) { state.liked = !on; renderPlayer(); return toast(e.message); }
  }
  delete cache.tracks;
  toast(on ? 'Saved to Liked Songs' : 'Removed from Liked Songs');
  if (state.view.name === 'songs' || state.view.name === 'albums') render();
}

/* devices ----------------------------------------------------------- */
const demoDevices = [
  { id: 'd1', name: 'This PC', type: 'Computer', is_active: true, volume_percent: 60 },
  { id: 'd2', name: 'Phone', type: 'Smartphone', is_active: false },
];
async function toggleDevices() {
  const box = $('#devices');
  if (!box.hidden) { box.hidden = true; return; }
  box.innerHTML = '<h4>Connect to a device</h4><div class="empty" style="padding:8px 10px">Looking...</div>';
  box.hidden = false;
  let list = [];
  try { list = await getDevices(); } catch (e) { toast(e.message); }
  const ic = (t) => (t === 'Smartphone' ? ICON.phone : t === 'Computer' ? ICON.computer : ICON.speaker);
  box.innerHTML = `<h4>Connect to a device</h4>
    ${list.length ? list.map((d) => `<button class="dev ${d.is_active ? 'on' : ''}" data-dev="${esc(d.id)}">${ic(d.type)}<span>${esc(d.name)}<small>${d.is_active ? 'Playing here' : esc(d.type)}</small></span></button>`).join('') : '<div class="empty" style="padding:8px 10px">No devices online.</div>'}
    <div class="sep"></div>
    <button class="dev" data-dev="__launch">${ICON.launch}<span>Start Spotify on this PC<small>Runs minimized in the background</small></span></button>`;
}
async function transferTo(id) {
  $('#devices').hidden = true;
  if (id === '__launch') {
    if (!host()) return toast('Only available in the desktop app');
    host().launch_spotify(); toast('Starting Spotify...');
    const d = await waitForDevice(25000);
    if (d) { await transferTo(d.id); }
    return;
  }
  if (state.demo) { demoDevices.forEach((d) => { d.is_active = d.id === id; }); return toast('Switched device'); }
  try { await api('/me/player', { method: 'PUT', body: { device_ids: [id], play: !!state.pb?.is_playing } }); toast('Switched device'); } catch (e) { handleErr(e); }
  setTimeout(syncPlayback, 800);
}

/* create playlist --------------------------------------------------- */
function askText(title, placeholder) {
  return new Promise((resolve) => {
    const m = $('#prompt'), inp = $('#promptInput');
    $('#promptTitle').textContent = title; inp.value = ''; inp.placeholder = placeholder;
    m.hidden = false; setTimeout(() => inp.focus(), 30);
    const done = (v) => { m.hidden = true; $('#promptOk').onclick = null; inp.onkeydown = null; m.onclick = null; resolve(v); };
    $('#promptOk').onclick = () => done(inp.value.trim());
    inp.onkeydown = (e) => { if (e.key === 'Enter') done(inp.value.trim()); if (e.key === 'Escape') done(''); };
    m.onclick = (e) => { if (e.target === m || e.target.hasAttribute('data-close')) done(''); };
  });
}
async function makePlaylist(name) {
  try { return await api('/me/playlists', { method: 'POST', body: { name, public: false } }); } catch (e) {
    if (e.status !== 404 && e.status !== 405) throw e;
    state.me ||= await api('/me');
    return api(`/users/${encodeURIComponent(state.me.id)}/playlists`, { method: 'POST', body: { name, public: false } });
  }
}
async function createPlaylist() {
  const name = await askText('New playlist', 'Playlist name');
  if (!name) return;
  if (state.demo) {
    const p = { kind: 'playlist', id: 'p' + Date.now(), uri: '', name, sub: '0 songs', img: window.makeArt(name, 'moon'), count: 0 };
    DEMO.playlists.unshift(p); items.set('playlist:' + p.id, p); render(); return;
  }
  try {
    await makePlaylist(name);
    delete cache.playlists; toast(`Created "${name}"`); render();
  } catch (e) { toast(e.message); }
}

/* demo player ------------------------------------------------------- */
const demo = { queue: DEMO.tracks, idx: 0, liked: new Set(['t0']) };
function startDemo(t) {
  const ctx = smart.ctx;
  optimisticTrack(t)();
  if (smart.queueOf === demo.queue) smart.ctx = ctx; else smart.queueOf = demo.queue;  // still the same sample list
  state.pb.device = { ...(state.pb.device || {}), name: 'This PC', volume_percent: state.pb.device?.volume_percent ?? 60 };
  checkLiked(t.id); renderPlayer();
}
function demoAdvance(dir) {
  const pb = state.pb; if (!pb) return;
  if (dir > 0 && pb.repeat_state === 'track') { pb.progress_ms = 0; state.pbAt = performance.now(); return renderPlayer(); }
  if (dir > 0 && smartDue()) {
    const t = smart.recs.shift();
    smart.pushed.set(t.uri, { ...t, age: 0 }); smartMark(t);
    return startDemo(t);
  }
  const n = demo.queue.length;
  demo.idx = pb.shuffle_state && dir > 0 ? Math.floor(Math.random() * n) : (demo.idx + dir + n) % n;
  startDemo(demo.queue[demo.idx]);
}

/* ------------------------------------------------------------------ living artwork (2.0) */
/* The playing cover becomes the room: its colours (--a1..3) tint the whole window, a
   blurred copy fills the background, light drifts and dust floats in it. When the album
   changes, the new cover grows out of the player and becomes the background. */
const zk = () => { const r = document.body.getBoundingClientRect(); return r.width ? document.body.offsetWidth / r.width : 1; };
const palette = { art: null };
const colorCache = new Map();
function artColors(url) {
  if (!colorCache.has(url)) {
    if (colorCache.size > 60) colorCache.delete(colorCache.keys().next().value);
    colorCache.set(url, new Promise((res) => {
      const im = new Image();
      im.crossOrigin = 'anonymous';
      im.onload = () => {
        try {
          const c = document.createElement('canvas'); c.width = c.height = 28;
          const x = c.getContext('2d', { willReadFrequently: true });
          x.drawImage(im, 0, 0, 28, 28);
          const d = x.getImageData(0, 0, 28, 28).data;
          const B = new Map();
          for (let i = 0; i < d.length; i += 4) {
            const r = d[i], g = d[i + 1], b = d[i + 2];
            const k = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
            const e = B.get(k) || { r: 0, g: 0, b: 0, n: 0 };
            e.r += r; e.g += g; e.b += b; e.n++; B.set(k, e);
          }
          const cols = [...B.values()].map((e) => {
            const r = e.r / e.n, g = e.g / e.n, b = e.b / e.n, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
            const sat = mx ? (mx - mn) / mx : 0, lum = (mx + mn) / 2;
            return { c: [r, g, b], n: e.n, sat, lum, score: e.n * (0.25 + sat * 2.5) * (lum < 30 ? 0.15 : lum > 235 ? 0.4 : 1) };
          }).sort((a, b) => b.score - a.score);
          const hue = ([r, g, b]) => { const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn || 1;
            const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; return (h * 60 + 360) % 360; };
          const far = (a, b) => {  // a different colour, not just a darker shade of the same one
            const dh = Math.abs(hue(a) - hue(b)), dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
            return dist > 130 || (dist > 60 && Math.min(dh, 360 - dh) > 40);
          };
          const pick = [cols[0]];
          for (const c of cols) { if (pick.length >= 3) break; if (pick.every((p) => far(p.c, c.c))) pick.push(c); }
          while (pick.length < 3) pick.push({ c: pick[pick.length - 1].c.map((v) => v * 0.5) });
          res(pick.map((p, i) => liftColor(p.c, i)));
        } catch { res(null); }  // image without CORS: canvas can't read it
      };
      im.onerror = () => res(null);
      im.src = url;
    }));
  }
  return colorCache.get(url);
}
function liftColor([r, g, b], i) {  // keep the colours glowing, not muddy: lighter for the main one
  const mx = Math.max(r, g, b) || 1;
  const want = [215, 160, 110][i];
  const k = Math.min(3, want / mx);
  const sat = (v) => Math.round(Math.min(255, v * k));
  return `rgb(${sat(r)}, ${sat(g)}, ${sat(b)})`;
}
function applyPalette() {
  let c;
  if (settings.theme === 'mono') c = ['#d9d9df', '#6c6c74', '#2d2d34'];
  else if (settings.theme === 'custom') { const h = settings.accent || '#a78bfa'; c = [h, `color-mix(in srgb, ${h} 60%, #000)`, `color-mix(in srgb, ${h} 30%, #000)`]; }
  else c = palette.art || ['#9a9aa2', '#55555c', '#2a2a30'];
  const root = document.documentElement.style;
  root.setProperty('--a1', c[0]); root.setProperty('--a2', c[1]); root.setProperty('--a3', c[2]);
}

let atmoFront = 0;
async function setAtmo(img) {
  const L = [$('#glow'), $('#glow2')];
  const back = L[1 - atmoFront];
  await setBlurBg(back, img, 'saturate(140%)');
  if (back.dataset.src !== img) return;
  back.classList.add('on'); L[atmoFront].classList.remove('on');
  atmoFront = 1 - atmoFront;
}

function signature(img) {
  if (settings.motion === 'off' || document.hidden) return;
  const ease = 'cubic-bezier(.2,.7,.1,1)';
  const target = npOpen ? NP.art : P.art;
  target.animate([{ transform: 'scale(.88)', opacity: 0, filter: 'blur(14px)' }, { transform: 'scale(1)', opacity: 1, filter: 'blur(0)' }], { duration: 900, easing: ease, delay: 120, fill: 'backwards' });
  if (settings.motion !== 'signature') return;
  const r = target.getBoundingClientRect(); if (!r.width) return;
  const k = zk(), x = r.left * k, y = r.top * k, w = r.width * k, h = r.height * k;
  const W = document.body.offsetWidth, H = document.body.offsetHeight;
  const s = Math.max(W / w, H / h) * 1.15;
  const el = document.createElement('img');
  el.className = 'sig'; el.src = img;
  Object.assign(el.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
  document.body.appendChild(el);
  el.animate([
    { transform: 'translate(0, 0) scale(1)', opacity: 0.95, filter: 'blur(0px)', borderRadius: '16px' },
    { transform: `translate(${(W - w * s) / 2 - x}px, ${(H - h * s) / 2 - y}px) scale(${s})`, opacity: 0, filter: 'blur(36px)', borderRadius: '0px' },
  ], { duration: 1400, easing: ease, fill: 'forwards' }).onfinish = () => el.remove();
  setTimeout(() => el.remove(), 1600);  // also when the window was in the background meanwhile
}

/* the hero of an album, playlist or artist page grows out of the card you clicked */
let flipFrom = null;
function flipHero() {
  const f = flipFrom; flipFrom = null;
  const hero = $('#content .hero'); if (!hero) return;
  const img = hero.querySelector('.cover img');
  artColors(img.src).then((c) => { if (c) { hero.style.setProperty('--h1', c[0]); hero.style.setProperty('--h2', c[2]); } });
  if (!f || settings.motion === 'off' || Date.now() - f.at > 4000) return;
  const to = img.getBoundingClientRect(); if (!to.width) return;
  const k = zk();
  img.animate([
    { transform: `translate(${(f.r.left - to.left) * k}px, ${(f.r.top - to.top) * k}px) scale(${f.r.width / to.width})`, transformOrigin: '0 0', borderRadius: '8px' },
    { transform: 'none', transformOrigin: '0 0' },
  ], { duration: 650, easing: 'cubic-bezier(.2,.8,.2,1)' });
}

/* ------------------------------------------------------------------ visualizer, light and dust */
/* Spotify doesn't give apps the audio itself, so all of this is drawn, not measured: the
   shape is unique per song, it moves while playing and settles when paused. */
const viz = { last: 0, beat: 0, phase: 0, bpm: 100, color: '154,154,162', colorAt: 0 };
function seedWave(it) {
  if (wave.id === it.id) return;
  wave.id = it.id;
  let h = 2166136261;
  for (const c of String(it.id)) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const rnd = () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0) / 4294967296);
  wave.seed = Array.from({ length: 9 }, rnd);
  viz.bpm = 78 + wave.seed[0] * 56;
}
let framesOn = false;
function startFrames() { if (!framesOn) { framesOn = true; viz.last = performance.now(); requestAnimationFrame(frame); } }
function frame(now) {
  // only cinematic mode moves; the main window stays still (each frame makes Windows redraw
  // the see-through window, which is what costs CPU)
  if (!npOpen) { framesOn = false; drawDust(0, false); return; }
  requestAnimationFrame(frame);
  const playing = !!state.pb?.is_playing;
  // 20 fps while you watch, 4 fps while another window is in front (a game, say), 1 when paused
  if (now - viz.last < (!playing && wave.amp < 0.17 ? 1000 : document.hasFocus() ? 50 : 250)) return;
  const dt = Math.min(0.1, (now - viz.last) / 1000);
  viz.last = now;
  wave.amp += ((playing ? 1 : 0.16) - wave.amp) * Math.min(1, dt * 2.5);
  wave.t += dt * (0.25 + 0.75 * wave.amp);
  if (playing) viz.phase += dt * viz.bpm / 60;
  const b = Math.pow(Math.max(0, Math.cos(viz.phase * Math.PI * 2)), 10) * wave.amp;
  viz.beat += (b - viz.beat) * 0.55;
  if (now - viz.colorAt > 800) {
    viz.colorAt = now;
    const m = getComputedStyle(document.documentElement).getPropertyValue('--a1').match(/[\d.]+/g);
    if (m) viz.color = m.slice(0, 3).map((v) => Math.round(+v)).join(',');
  }
  if (state.pb?.item) {
    if (npOpen) {
      drawViz(NP.canvas, settings.viz === 'off' ? 'wave' : settings.viz, 1);
      tickLyrics();
      NP.pos.textContent = fmt(curPos());
      const bt = viz.beat.toFixed(3);
      NP.el.style.setProperty('--beat', bt); $('#atmo').style.setProperty('--beat', bt);
    }
  }
  drawDust(dt, playing);
}

function vizVal(u) {  // 0..1: how loud the drawn song is at u (0 = start, 1 = end)
  return Math.min(1, (Math.abs(waveY(u, 0, 2) - 1) / 0.47) * 0.65 + (Math.abs(waveY(u, 1, 2) - 1) / 0.47) * 0.35);
}
function drawViz(c, style, strength) {
  if (!c || style === 'off') { if (c && c.width) { c.width = 0; } return; }
  const W = c.clientWidth, H = c.clientHeight;
  if (!W || !H) return;
  const k = (window.devicePixelRatio || 1) * (ZOOM[settings.size] || 1);
  if (c.width !== Math.round(W * k) || c.height !== Math.round(H * k)) { c.width = Math.round(W * k); c.height = Math.round(H * k); }
  const ctx = c.getContext('2d');
  ctx.setTransform(k, 0, 0, k, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const dur = state.pb?.item?.duration_ms || 1;
  const prog = Math.min(1, Math.max(0, curPos() / dur));
  if (style === 'wave') return drawWaveOn(ctx, W, H, prog);
  const gap = style === 'mini' ? 5 : 6, bw = style === 'mini' ? 2 : 2.4;
  const n = Math.floor(W / gap);
  const tint = settings.theme === 'mono' ? '255,255,255' : viz.color;
  for (let i = 0; i < n; i++) {
    const u = (i + 0.5) / n, x = i * gap + (gap - bw) / 2;
    const v = vizVal(u) * strength;
    const done = u <= prog;
    ctx.fillStyle = done ? `rgba(255,255,255,${style === 'mini' ? 0.85 : 0.95})` : `rgba(${tint},${style === 'mini' ? 0.28 : 0.34})`;
    if (style === 'bars') {
      const h = Math.max(2, v * H * 0.92);
      if (h <= 2.5) { ctx.beginPath(); ctx.arc(x + bw / 2, H - 2, 1.1, 0, Math.PI * 2); ctx.fill(); }
      else ctx.fillRect(x, H - h, bw, h);
    } else {  // mirror and mini: grow up and down from the middle
      const h = Math.max(2, v * H * 0.95);
      ctx.fillRect(x, (H - h) / 2, bw, h);
    }
  }
  if (style !== 'mini') {  // playhead
    const hx = prog * W;
    ctx.fillStyle = '#fff'; ctx.shadowColor = `rgba(${tint},1)`; ctx.shadowBlur = 12;
    ctx.fillRect(hx - 1, style === 'bars' ? 0 : H * 0.08, 2, style === 'bars' ? H : H * 0.84);
    ctx.shadowBlur = 0;
  }
}

const dust = { pts: [], on: false };
function drawDust(dt, playing) {
  const c = $('#dust');
  const want = npOpen && settings.particles && settings.motion !== 'off' && !!state.pb?.item;  // only in cinematic mode
  if (!want) { if (dust.on) { c.width = 0; dust.on = false; } return; }
  dust.on = true;
  const W = c.clientWidth, H = c.clientHeight;
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const count = 46;
  while (dust.pts.length < count) dust.pts.push({ x: Math.random() * W, y: Math.random() * H, r: 0.5 + Math.random() * 1.7, vy: 6 + Math.random() * 16, vx: (Math.random() - 0.5) * 6, tw: Math.random() * 6.3, c: Math.random() < 0.6 });
  if (dust.pts.length > count) dust.pts.length = count;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  const speed = (playing ? 1 : 0.3) * (1 + (npOpen ? viz.beat * 1.5 : 0));
  for (const p of dust.pts) {
    p.y -= p.vy * dt * speed; p.x += p.vx * dt * speed; p.tw += dt * 1.3;
    if (p.y < -6) { p.y = H + 6; p.x = Math.random() * W; }
    if (p.x < -6) p.x = W + 6; else if (p.x > W + 6) p.x = -6;
    const a = (0.12 + 0.38 * (0.5 + 0.5 * Math.sin(p.tw))) * (npOpen ? 1.25 : 0.8);
    ctx.fillStyle = p.c ? `rgba(${viz.color},${a})` : `rgba(255,255,255,${a * 0.8})`;
    ctx.beginPath(); ctx.arc(p.x, p.y, p.r * (npOpen ? 1.2 : 1), 0, Math.PI * 2); ctx.fill();
  }
}

/* ------------------------------------------------------------------ Now Playing view */
/* Opened by clicking the cover. Spotify doesn't give apps the audio itself, so the
   wave is drawn, not measured: its shape is unique per song, it moves while
   playing, settles when paused, and doubles as the progress bar (click to jump). */
const NP = { el: $('#np'), art: $('#npArt'), title: $('#npTitle'), artist: $('#npArtist'), canvas: $('#npWave'), pos: $('#npPos'), dur: $('#npDur') };
let npOpen = false, npIdleT = 0;
const wave = { t: 0, amp: 0, seed: [] };

function openNP() {
  if (!state.pb?.item || npOpen) return;
  npOpen = true;
  closeSettings(); $('#devices').hidden = true;
  NP.el.classList.remove('closing');
  NP.el.hidden = false;
  const from = P.art.getBoundingClientRect();
  document.body.classList.add('np-open');
  NP.art.dataset.src = '';
  renderPlayer();
  npWake();
  startFrames();
  // the cover travels from the player to the middle of the window
  requestAnimationFrame(() => {
    const to = NP.art.getBoundingClientRect(), k = zk();
    if (!from.width || !to.width || settings.motion === 'off') return;
    NP.art.animate([{ transform: `translate(${(from.left - to.left) * k}px, ${(from.top - to.top) * k}px) scale(${from.width / to.width})`, transformOrigin: '0 0' },
      { transform: 'none', transformOrigin: '0 0' }], { duration: 700, easing: 'cubic-bezier(.2,.8,.2,1)' });
  });
}
const toggleNP = () => (npOpen ? closeNP() : openNP());
function closeNP() {
  if (!npOpen) return;
  npOpen = false;
  clearTimeout(npIdleT);
  NP.el.classList.add('closing');
  document.body.classList.remove('np-open');
  setTimeout(() => { if (!npOpen) { NP.el.hidden = true; NP.el.classList.remove('closing', 'idle'); } }, 220);
}

function syncNP(img) {
  const it = state.pb.item;
  if (NP.art.dataset.src !== img) { NP.art.dataset.src = img; NP.art.src = img; }
  NP.title.textContent = P.title.textContent;
  NP.artist.textContent = P.artist.textContent;
  NP.dur.textContent = fmt(it.duration_ms);
  NP.el.classList.toggle('with-lyrics', settings.lyrics !== false);
  if (settings.lyrics !== false) loadLyrics(it);
}

/* lyrics (from LRCLIB, through app.py): the line being sung lights up and stays in view */
const LYR = { box: $('#npLyrics'), el: $('#npLyr'), key: null, data: null, idx: -2, failedAt: 0, handsOffUntil: 0, jump: true };

function lyrMsg(text) {
  LYR.data = null;
  LYR.el.className = 'lyr msg';
  LYR.el.textContent = text;
  // no words to show: the cover takes the middle, with this note under it
  NP.el.classList.toggle('words-none', !!text && text !== 'Looking for lyrics…');
}

async function loadLyrics(it) {
  const key = it.id || it.uri || it.name;
  if (LYR.key === key && !(LYR.failedAt && Date.now() - LYR.failedAt > 30000)) return;
  LYR.key = key; LYR.failedAt = 0; LYR.idx = -2; LYR.jump = true;
  LYR.box.scrollTop = 0;
  if (state.demo) return lyrMsg('Lyrics show up for songs from your Spotify account');
  if (it.type === 'episode') return lyrMsg('No lyrics for podcasts');
  if (!host()?.lyrics) return lyrMsg('Lyrics work in the Adraxz app');
  lyrMsg('');
  const loading = setTimeout(() => { if (LYR.key === key && !LYR.data) lyrMsg('Looking for lyrics…'); }, 500);
  let r;
  try { r = await host().lyrics(it.name, it.artists?.[0]?.name || '', it.album?.name || '', it.duration_ms || 0); }
  catch { r = { error: true }; }
  clearTimeout(loading);
  if (LYR.key !== key) return;  // the song changed meanwhile
  if (r?.error) { LYR.failedAt = Date.now(); return lyrMsg("Couldn't load lyrics. Check your internet connection."); }
  if (!r) return lyrMsg('No lyrics found for this song');
  if (r.instrumental) return lyrMsg('♪  Instrumental  ♪');
  LYR.data = r;
  NP.el.classList.remove('words-none');
  LYR.el.className = r.synced ? 'lyr' : 'lyr plain';
  LYR.el.textContent = '';
  if (!r.synced) {
    const note = document.createElement('div');
    note.className = 'lyr-note'; note.textContent = 'These lyrics aren’t timed to the music';
    LYR.el.append(note);
  }
  for (const line of r.lines) {
    const d = document.createElement('div');
    d.className = 'l';
    d.textContent = line.text || (r.synced ? '♪' : '');
    if (r.synced && !line.text) d.classList.add('gap');
    if (r.synced) d.onclick = () => {  // jump to this line
      LYR.handsOffUntil = 0;
      control(`/me/player/seek?position_ms=${line.t}`, 'PUT', null, () => { state.pb.progress_ms = line.t; state.pbAt = performance.now(); });
    };
    LYR.el.append(d);
  }
  if (!r.synced) LYR.box.scrollTop = 0;
}

function lyrScroll(smooth) {
  const el = LYR.el.children[Math.max(0, LYR.idx)];
  if (!el) return;
  const top = el.offsetTop - LYR.box.clientHeight * 0.36 + el.offsetHeight / 2;
  LYR.box.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' });
}

function tickLyrics() {
  if (!LYR.data?.synced || !NP.el.classList.contains('with-lyrics')) return;
  const pos = curPos() + 200;  // light up a moment early, like a karaoke screen
  const lines = LYR.data.lines;
  let i = -1;
  while (i + 1 < lines.length && lines[i + 1].t <= pos) i++;
  const now = performance.now();
  if (LYR.handsOffUntil && now > LYR.handsOffUntil) { LYR.handsOffUntil = 0; lyrScroll(true); }
  if (i === LYR.idx) return;
  LYR.idx = i;
  [...LYR.el.children].forEach((d, n) => { d.classList.toggle('past', n < i); d.classList.toggle('now', n === i); });
  if (!LYR.handsOffUntil) lyrScroll(!LYR.jump);
  LYR.jump = false;
}

// controls fade out after a few seconds without mouse movement
function npWake() {
  NP.el.classList.remove('idle');
  clearTimeout(npIdleT);
  npIdleT = setTimeout(() => { if (npOpen && state.pb?.is_playing) NP.el.classList.add('idle'); }, 3000);
}

function waveY(u, layer, H) {
  const [a, b, c, d, e, f, g, k, m] = wave.seed;
  const t = wave.t;
  // song-specific loudness envelope, tapered at both ends
  const env = Math.pow(Math.sin(Math.PI * u), 0.7) *
    (0.45 + 0.55 * (0.5 + 0.5 * (Math.sin(u * (5 + a * 6) + b * 6) * 0.55 + Math.sin(u * (11 + c * 9) + d * 6) * 0.3 + Math.sin(u * (23 + e * 10) + f * 6) * 0.15)));
  const pulse = 0.85 + 0.15 * Math.sin(t * 3.1 + g * 6);
  const L = [[1, 1, 0], [0.75, 1.55, 2.1], [0.55, 2.2, 4.3]][layer];
  const osc = Math.sin(u * (12 + k * 6) * L[1] + t * 1.9 * (layer % 2 ? -1 : 1) + L[2]) * 0.6 +
              Math.sin(u * (29 + m * 8) * L[1] - t * 1.2 + L[2] * 1.7) * 0.4;
  return H / 2 + H * 0.47 * wave.amp * env * pulse * L[0] * osc;
}

function drawWaveOn(ctx, W, H, prog) {
  const step = 5;
  [2, 1, 0].forEach((layer) => {
    const alpha = [1, 0.5, 0.3][layer];
    const g = ctx.createLinearGradient(0, 0, W, 0);
    g.addColorStop(0, `rgba(255,255,255,${0.95 * alpha})`);
    g.addColorStop(prog, `rgba(255,255,255,${0.95 * alpha})`);
    g.addColorStop(Math.min(1, prog + 0.0005), `rgba(255,255,255,${0.26 * alpha})`);
    g.addColorStop(1, `rgba(255,255,255,${0.26 * alpha})`);
    ctx.strokeStyle = g;
    ctx.lineWidth = [2.2, 1.5, 1.1][layer];
    ctx.lineJoin = 'round';
    ctx.beginPath();
    let px = 0, py = waveY(0, layer, H);
    ctx.moveTo(px, py);
    for (let x = step; x <= W + step; x += step) {
      const xx = Math.min(x, W), y = waveY(xx / W, layer, H);
      ctx.quadraticCurveTo(px, py, (px + xx) / 2, (py + y) / 2);
      px = xx; py = y;
    }
    ctx.lineTo(px, py);
    ctx.stroke();
  });
  // playhead
  const hx = prog * W, hy = waveY(prog, 0, H);
  ctx.shadowColor = 'rgba(255,255,255,.9)'; ctx.shadowBlur = 12;
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.arc(hx, hy, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.shadowBlur = 0;
}

function bindNP() {
  P.art.addEventListener('click', openNP);
  NP.art.addEventListener('click', closeNP);
  $('#npClose').onclick = closeNP;
  $('#npPlay').onclick = cmd.toggle;
  $('#npPrev').onclick = cmd.prev;
  $('#npNext').onclick = cmd.next;
  NP.el.addEventListener('mousemove', npWake);
  P.artist.onclick = () => { const a = state.pb?.item?.artists?.[0]; if (a?.id && !state.demo) { $('#q').value = ''; go({ name: 'artist', id: a.id }); } else if (state.demo) go({ name: 'artist', id: 'd0' }); };
  // scrolling the lyrics yourself pauses following the song for a few seconds
  ['wheel', 'pointerdown'].forEach((ev) => LYR.box.addEventListener(ev, () => { LYR.handsOffUntil = performance.now() + 4000; }, { passive: true }));
  NP.canvas.addEventListener('pointerdown', (e) => {
    const r = NP.canvas.getBoundingClientRect();
    const f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const ms = Math.round(f * (state.pb?.item?.duration_ms || 0));
    control(`/me/player/seek?position_ms=${ms}`, 'PUT', null, () => { state.pb.progress_ms = ms; state.pbAt = performance.now(); });
  });
}

/* ------------------------------------------------------------------ Smart Shuffle
   Shuffle's third state: your playlist, shuffled by Spotify, with a recommended song after
   every few of its own. Spotify's recommendations, related artists and mood data are closed
   to apps like Adraxz, so the picks are made here: more from the playlist's artists, its
   genres, and songs you play a lot that fit it. A pick goes into Spotify's queue just before
   it's needed, so it can be removed until then, and it is never saved to the playlist. */
const SMART_GAP = 3;             // playlist songs between two recommendations
const SMART_REST = 21 * 864e5;   // don't suggest the same song again for three weeks
const SPARK = '<svg viewBox="0 0 24 24" class="solid spark"><path d="M12 2.5c.9 5.6 3.9 8.6 9.5 9.5-5.6.9-8.6 3.9-9.5 9.5-.9-5.6-3.9-8.6-9.5-9.5 5.6-.9 8.6-3.9 9.5-9.5z"/></svg>';
const smart = { on: store.get('smart') === true, ctx: null, src: [], recs: [], since: 1, last: null, cur: null, pushed: new Map(), dropped: new Set(),
  token: 0, loading: false, note: '', grace: 0, pushing: false, failedOn: null, startedAt: 0, refillAt: 0, queue: null };
const songKey = (name, artist) => `${String(name).toLowerCase().replace(/\s*[([](feat|with|ft)\b.*$|\s+-\s+.*(remaster|version|edit|mono|stereo|live).*$/i, '').trim()}|${String(artist || '').toLowerCase()}`;
const smartSrcCache = new Map();

function smartTrack(t) {  // a full Spotify track, with what the picks need
  const n = t && !t.is_local && normTrack(t);
  return n && { ...n, img: pickImg(t.album?.images, 64) || n.img, ars: (t.artists || []).map((a) => ({ id: a.id, name: a.name })), year: parseInt(t.album?.release_date, 10) || 0 };
}
const keyOf = (t) => songKey(t.name, t.ars ? t.ars[0]?.name : (t.artists || '').split(', ')[0]);

/* genres (and a picture) of an artist: asked once per artist, then kept */
const artistMem = new Map(Object.entries(store.get('artistInfo') || {}));
async function artistInfo(id) {
  if (!id) return { g: [], img: '' };
  if (artistMem.has(id)) return artistMem.get(id);
  try {
    const a = await api(`/artists/${id}`);
    const v = { g: a.genres || [], img: pickImg(a.images, 160) || '' };
    artistMem.set(id, v);
    try { store.set('artistInfo', Object.fromEntries([...artistMem].slice(-600))); } catch { /* storage full: this session only */ }
    return v;
  } catch (e) { if (e.busy || e.auth) throw e; return { g: [], img: '' }; }
}

function smartStart() {
  smart.on = true; smart.ctx = null; smart.since = 1; smart.note = '';
  store.set('smart', true);
  toast('Smart Shuffle: your music, with recommended songs mixed in');
}
function smartStop() {
  if (!smart.on) return;
  smart.on = false; smart.recs = []; smart.ctx = null; smart.token++; smart.loading = false; smart.note = '';
  store.set('smart', false);
}

const smartSeen = store.get('smartSeen') || { songs: {}, artists: {} };  // when a song was suggested; artists whose picks you skip
function smartMark(t, removed) {
  smartSeen.songs[t.uri] = { t: Date.now(), ...(removed ? { x: 1 } : {}) };
  const old = Object.entries(smartSeen.songs).sort((a, b) => b[1].t - a[1].t).filter(([, v]) => Date.now() - v.t < 120 * 864e5).slice(0, 800);
  smartSeen.songs = Object.fromEntries(old);
  store.set('smartSeen', smartSeen);
}
function smartDislike(t, n = 1) {
  const id = t.ars?.[0]?.id; if (!id) return;
  smartSeen.artists[id] = Math.min(5, (smartSeen.artists[id] || 0) + n);
  store.set('smartSeen', smartSeen);
}

/* the songs of what's playing: they decide what fits, and are never recommended themselves */
async function smartSource(ctx) {
  if (state.demo) return demo.queue.map((t) => ({ ...t, ars: [{ id: t.artists, name: t.artists }], year: 0 }));
  if (smartSrcCache.has(ctx)) return smartSrcCache.get(ctx);
  const [, kind, id] = ctx.split(':');
  const out = [];
  const pages = async (path, n, max) => {
    for (let o = 0; o < max; o += n) {
      const r = await api(`${path}${path.includes('?') ? '&' : '?'}limit=${n}&offset=${o}`);
      (r.items || []).forEach((i) => { const t = smartTrack(trackItem(i)); if (t) out.push(t); });
      if (!r.next || (r.items || []).length < n) break;
    }
  };
  try {
    if (kind === 'playlist') {
      try { await pages(`/playlists/${id}/items`, 50, 500); } catch (e) { if (e.busy || e.auth || out.length) throw e; await pages(`/playlists/${id}/tracks`, 50, 500); }
    } else if (kind === 'collection' || /:collection$/.test(ctx)) await pages('/me/tracks', 50, 400);
    else if (kind === 'album') { const a = await api(`/albums/${id}`); a.tracks.items.forEach((t) => { const x = smartTrack({ ...t, album: a }); if (x) out.push(x); }); }
  } catch (e) { if (e.busy || e.auth) throw e; }  // a playlist Spotify won't show to apps: use the queue instead
  if (!out.length) {
    const q = await api('/me/player/queue');
    [q.currently_playing, ...(q.queue || [])].forEach((t) => { const x = smartTrack(t); if (x) out.push(x); });
  } else {
    if (smartSrcCache.size > 5) smartSrcCache.delete(smartSrcCache.keys().next().value);
    smartSrcCache.set(ctx, out);
  }
  return out;
}

async function smartPick(src, alive) {
  const have = new Set(src.map(keyOf)), haveUri = new Set(src.map((t) => t.uri));
  smart.recs.forEach((t) => have.add(keyOf(t)));
  if (state.demo) return DEMO.more.filter((t) => !have.has(keyOf(t))).sort(() => Math.random() - 0.5).slice(0, 8);
  const weight = new Map(), names = new Map();
  src.forEach((t) => t.ars.forEach((a, i) => { if (a.id) { weight.set(a.id, (weight.get(a.id) || 0) + (i ? 0.5 : 1)); names.set(a.id, a.name); } }));
  const ranked = [...weight].sort((a, b) => b[1] - a[1]);
  const maxW = ranked[0]?.[1] || 1;
  const years = src.map((t) => t.year).filter(Boolean).sort((a, b) => a - b), midYear = years[years.length >> 1] || 0;
  // what you listen to: plays Adraxz saw in the last 60 days, and Spotify's list of your top songs
  const loved = new Map(), fresh = new Set();
  for (const r of await DB.load(Date.now() - 60 * 864e5).catch(() => [])) {
    if (r.ai?.[0]) loved.set(r.ai[0], (loved.get(r.ai[0]) || 0) + r.ms);
    if (r.t > Date.now() - 2 * 864e5) fresh.add(songKey(r.n, r.ar?.[0]));  // just heard it
  }
  const maxLoved = Math.max(1, ...loved.values());
  const found = new Map();
  const add = (raw, from, reason) => {
    const t = smartTrack(raw); if (!t) return;
    const k = keyOf(t);
    if (have.has(k) || haveUri.has(t.uri) || fresh.has(k)) return;
    const f = found.get(k) || { t, from: new Set(), reason };
    f.from.add(from); found.set(k, f);
  };
  const ask = async (q, offset) => { try { return (await api(`/search?${new URLSearchParams({ q, type: 'track', limit: 10, offset })}`)).tracks?.items || []; } catch (e) { if (e.busy || e.auth) throw e; return []; } };
  const clean = (s) => s.replace(/"/g, '');
  // the two main artists, and three others: a different corner of the playlist every time
  const chosen = ranked.slice(0, 2);
  const rest = ranked.slice(2).map((x) => [x, Math.random() * (0.4 + x[1] / maxW)]).sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]);
  for (const [id] of [...chosen, ...rest]) {
    if (!alive()) return [];
    const name = names.get(id);
    (await ask(`artist:"${clean(name)}"`, Math.floor(Math.random() * 3) * 10)).filter((t) => (t.artists || []).some((a) => a.id === id)).forEach((t) => add(t, 'artist', `More from ${name}`));
  }
  const genres = new Map();
  for (const [id, w] of ranked.slice(0, 5)) { if (!alive()) return []; (await artistInfo(id)).g.forEach((g) => genres.set(g, (genres.get(g) || 0) + w)); }
  for (const [g] of [...genres].sort((a, b) => b[1] - a[1]).slice(0, 2)) {
    if (!alive()) return [];
    (await ask(`genre:"${clean(g)}"`, Math.floor(Math.random() * 4) * 10)).forEach((t) => add(t, 'genre', `Fits the ${g} here`));
  }
  for (const range of ['short_term', 'medium_term']) {
    const top = await ensureFor('smartTop:' + range, () => apiPage(`/me/top/tracks?limit={n}&time_range=${range}`, 50)).catch((e) => { if (e.busy || e.auth) throw e; return null; });
    for (const t of top?.items || []) {
      const id = t.artists?.[0]?.id;
      const fits = weight.has(id) || (artistMem.get(id)?.g || []).some((g) => genres.has(g));
      if (fits) add(t, 'taste', 'You play this a lot');
    }
  }
  const score = ({ t, from }) => {
    const id = t.ars[0]?.id;
    return Math.max(0, ...t.ars.map((a) => (weight.get(a.id) || 0) / maxW)) * 2.5 + (from.has('genre') ? 1.4 : 0) + (from.has('taste') ? 1 : 0)
      + ((loved.get(id) || 0) / maxLoved) * 1.2 + (midYear && t.year ? 0.7 * Math.max(0, 1 - Math.abs(t.year - midYear) / 15) : 0)
      - (smartSeen.artists[id] || 0) * 0.8 + Math.random() * 1.4;
  };
  const all = [...found.values()].map((f) => ({ ...f.t, reason: f.reason, s: score(f) })).sort((a, b) => b.s - a.s);
  const rested = (t, ms) => { const v = smartSeen.songs[t.uri]; return !v || (!v.x && Date.now() - v.t > ms); };
  let ok = all.filter((t) => rested(t, SMART_REST));
  if (ok.length < 4) ok = all.filter((t) => rested(t, 5 * 864e5));  // small playlists: come back to one sooner
  const out = [], count = {};
  while (out.length < 12) {  // best first, never the same artist twice in a row or more than three times
    const i = ok.findIndex((t) => t.ars[0]?.id !== out[out.length - 1]?.ars[0]?.id && (count[t.ars[0]?.id] || 0) < 3);
    if (i < 0) break;
    const [t] = ok.splice(i, 1);
    count[t.ars[0]?.id] = (count[t.ars[0]?.id] || 0) + 1; out.push(t);
  }
  if (!out.length && ok.length) out.push(ok[0]);
  return out;
}

async function smartPlan(more) {
  const tok = more ? smart.token : ++smart.token;
  const alive = () => smart.on && tok === smart.token;
  if (!more) { smart.recs = []; smart.src = []; }
  smart.loading = true; smart.note = ''; drawQueue();
  try {
    if (!smart.src.length) { const src = await smartSource(smart.ctx); if (!alive()) return; smart.src = src; }
    const list = await smartPick(smart.src, alive);
    if (!alive()) return;
    smart.recs.push(...list);
    if (!smart.recs.length) smart.note = 'Nothing new to recommend for this right now. It plays as a normal shuffle.';
  } catch (e) {
    if (!alive()) return;
    smart.note = e.busy ? 'Spotify is busy. Recommendations come back in a moment.' : 'Couldn\u2019t get recommendations. It plays as a normal shuffle.';
    if (e.busy) setTimeout(() => { if (alive() && !smart.recs.length) smartPlan(true); }, Math.max(3000, rate.until - Date.now() + 1500));
  } finally { if (tok === smart.token) { smart.loading = false; drawQueue(); } }
}

const smartDue = () => smart.on && smart.since >= SMART_GAP && smart.recs.length > 0 && !smart.pushed.size && !smart.pushing && state.pb?.repeat_state !== 'track' && !DJ.on;
async function smartPush() {  // hand the next pick to Spotify's queue
  const t = smart.recs.shift(); smart.pushing = true;
  try {
    await api(`/me/player/queue?uri=${encodeURIComponent(t.uri)}`, { method: 'POST' });
    smart.pushed.set(t.uri, { ...t, age: 0 }); smartMark(t);
  } catch { smart.recs.unshift(t); smart.failedOn = smart.last; } finally { smart.pushing = false; }
}
function smartTick() {  // near the end of a song (earlier while minimized: timers run slower then)
  if (state.demo || !state.pb?.is_playing || smart.failedOn === smart.last || !smartDue() || Date.now() < rate.until) return;
  if (state.pb.item.duration_ms - curPos() < (document.hidden ? 75000 : 20000)) smartPush();
}
const smartIs = (it) => {
  if (!it) return null;
  for (const [uri, t] of smart.pushed) if (uri === it.uri || uri === it.linked_from?.uri || keyOf(t) === songKey(it.name, it.artists?.[0]?.name)) return t;
  return null;
};
function smartStep() {  // on every player update
  const pb = state.pb, it = pb?.item;
  if (smart.on && it && (DJ.on || (!pb.shuffle_state && Date.now() > smart.grace))) smartStop();  // turned off here or on another device
  if (it && it.uri !== smart.last) {
    const was = smart.cur, len = Date.now() - smart.startedAt;
    if (was && keyOf(was) === songKey(it.name, it.artists?.[0]?.name)) smart.last = it.uri;  // the same song, now with Spotify's own details
    else {
      if (was && len < 30000 && len < was.dur * 0.5) smartDislike(was);  // skipped: fewer picks like it
      smart.last = it.uri; smart.startedAt = Date.now();
      const t = smartIs(it);
      smart.cur = t;
      if (t) {
        smart.pushed.delete(t.uri); smart.since = 0;
        if (smart.dropped.delete(t.uri)) setTimeout(() => { if (state.pb?.item?.uri === it.uri) cmd.next(); }, 250);  // you removed it after Spotify had it
      } else {
        smart.since++;
        for (const [u, x] of smart.pushed) if (++x.age > 4) smart.pushed.delete(u);
      }
      if (smart.on && smart.src.length && smart.recs.length < 3 && !smart.loading && Date.now() > smart.refillAt) { smart.refillAt = Date.now() + 6e5; smartPlan(true); }
      if (!$('#queue').hidden) setTimeout(loadQueue, state.demo ? 0 : 900);
    }
  }
  if (smart.on && it && (state.demo || !pb.optimistic) && !(smart.cur && !pb.context)) {
    const ctx = pb.context?.uri || 'list';
    if (ctx !== smart.ctx) { smart.ctx = ctx; smart.refillAt = 0; smartPlan(); }
  }
  // the button and the label
  const mode = pb?.shuffle_state ? (smart.on ? 'smart' : 'on') : 'off';
  P.shuffle.classList.toggle('smart', mode === 'smart');
  P.shuffle.title = { off: 'Shuffle', on: 'Shuffle is on. Click for Smart Shuffle', smart: 'Smart Shuffle is on. Click to turn shuffle off' }[mode];
  const tag = $('#recTag');
  tag.hidden = !smart.cur;
  if (smart.cur) tag.querySelector('span').textContent = `Recommended \u00b7 ${smart.cur.reason}`;
}

/* the queue: what plays next, with the recommendations marked */
function toggleQueue() {
  const box = $('#queue');
  if (!box.hidden) { box.hidden = true; return; }
  $('#devices').hidden = true;
  smart.queue = null; box.hidden = false; drawQueue(); loadQueue();
}
async function loadQueue() {
  if ($('#queue').hidden) return;
  if (state.demo) smart.queue = Array.from({ length: 12 }, (_, i) => demo.queue[(demo.idx + 1 + i) % demo.queue.length]);
  else {
    try { smart.queue = ((await api('/me/player/queue')).queue || []).map((t) => normTrack(t)).filter(Boolean); } catch (e) {
      if (e.auth) return;
      smart.queue = smart.queue || []; smart.queue.error = e.busy ? 'Spotify is busy. Open the queue again in a moment.' : 'Couldn\u2019t load the queue.';
    }
  }
  drawQueue();
}
function drawQueue() {
  const box = $('#queue');
  if (box.hidden) return;
  const own = smart.queue || [], out = [];
  let since = smart.since, r = 0;
  const waiting = own.some((t) => smartIs({ ...t, artists: [{ name: t.artists.split(', ')[0] }] }));
  for (const t of own.slice(0, 20)) {
    const rec = smartIs({ ...t, artists: [{ name: t.artists.split(', ')[0] }] });
    if (rec) { if (!smart.dropped.has(rec.uri)) out.push({ ...t, uri: rec.uri, reason: rec.reason }); since = 0; continue; }
    if (smart.on && since >= SMART_GAP && smart.recs[r] && !(waiting && !out.length)) { out.push(smart.recs[r++]); since = 0; }
    out.push(t); since++;
  }
  const sub = !smart.on ? '' : smart.loading && !smart.recs.length ? 'Finding songs that fit\u2026' : smart.note || 'Picked from this music\u2019s artists and genres and what you play. Spotify doesn\u2019t share a song\u2019s mood with apps.';
  box.innerHTML = `<h4>Next up${smart.on ? `<span class="q-smart">${SPARK}Smart Shuffle</span>` : ''}</h4>${sub ? `<p>${esc(sub)}</p>` : ''}
    <div class="q-list">${out.map((t) => `<div class="q-row${t.reason ? ' rec' : ''}"><img loading="lazy" src="${esc(t.img)}" alt=""><div><b>${esc(t.name)}</b><small>${esc(t.artists)}</small>${t.reason ? `<small class="q-why">${SPARK}Recommended \u00b7 ${esc(t.reason)}</small>` : ''}</div>${t.reason ? `<button data-drop="${esc(t.uri)}" title="Remove this recommendation"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>` : ''}</div>`).join('')
      || `<div class="empty">${smart.queue ? esc(smart.queue.error || 'Nothing is queued.') : 'Loading\u2026'}</div>`}</div>`;
}
function smartRemove(uri) {
  const i = smart.recs.findIndex((t) => t.uri === uri);
  const t = i >= 0 ? smart.recs.splice(i, 1)[0] : smart.pushed.get(uri);
  if (!t) return;
  if (i < 0) smart.dropped.add(uri);  // already in Spotify's queue, which apps can't edit: it gets skipped
  smartMark(t, true); drawQueue();
}

/* ------------------------------------------------------------------ listening history
   Weekly Diagnosis counts real plays only: the seconds Adraxz sees a song playing (on any
   device), plus what Spotify's own "recently played" list adds from while Adraxz was closed.
   Everything is kept in Adraxz's folder on this PC (localStorage in a browser preview). */
async function dbHost() {
  if (!window.chrome?.webview) return null;  // a browser preview
  for (let i = 0; i < 40; i++) { if (host()?.listening_add) return host(); await sleep(250); }
  throw new Error('Adraxz isn\u2019t ready to save yet');  // never keep history in the wrong place
}
const DB = {
  async add(recs) {
    if (!recs.length) return;
    const h = await dbHost();
    if (h?.listening_add) return h.listening_add(recs);
    store.set('lsHist', [...(store.get('lsHist') || []), ...recs]);
  },
  async load(from) {
    const h = await dbHost();
    const all = h?.listening_load ? await h.listening_load(from) : (store.get('lsHist') || []).filter((r) => r.t >= from);
    const seen = new Set(), me = userId();
    return all.filter((r) => { const k = r.t + r.id; if (seen.has(k) || (r.u && r.u !== me)) return false; seen.add(k); return true; }).sort((a, b) => a.t - b.t);
  },
  async reports() { const h = await dbHost(); return (h?.diagnosis_load ? await h.diagnosis_load() : store.get('lsDiag')) || {}; },
  async save(all) { const h = await dbHost(); return h?.diagnosis_save ? h.diagnosis_save(all) : store.set('lsDiag', all); },
};
const userId = () => state.me?.id || store.get('meId') || '';

const listen = { cur: null, at: 0, savedAt: 0 };
const isSong = (it) => !!it?.id && (it.type || 'track') === 'track' && /^spotify:track:/.test(it.uri || '');
function playRec(it, t, e, ms, src) {
  return { t: Math.round(t), e: Math.round(e), ms: Math.round(ms), id: it.id, uri: it.uri, n: it.name, ar: (it.artists || []).map((a) => a.name), ai: (it.artists || []).map((a) => a.id || ''),
    al: it.album?.name || '', ali: it.album?.id || '', im: pickImg(it.album?.images, 300) || '', d: it.duration_ms, src, u: userId() };
}
const listenRec = () => { const c = listen.cur; return { ...playRec(c.item, c.start, c.last, c.ms, 'a'), ...(c.cont ? { c: 1 } : {}) }; };
function listenClose() {
  const c = listen.cur; listen.cur = null;
  if (c && c.ms >= 5000) { listen.cur = c; const r = listenRec(); listen.cur = null; DB.add([r]).then(() => store.del('listenNow'), () => {}); } else store.del('listenNow');
}
function listenStep() {
  const now = performance.now(), dt = now - listen.at; listen.at = now;
  if (state.demo) return;
  const pb = state.pb, it = pb?.item, c = listen.cur;
  const pos = it ? curPos() : 0;
  if (c) {
    if (c.playing) { const add = Math.max(0, Math.min(dt, 65000, c.dur - c.pos + 300)); if (c.pos < c.dur) { c.ms += add; c.last = Date.now(); } }
    const same = it?.id === c.item.id;
    if (!same || (c.pos > c.dur * 0.9 && pos < c.dur * 0.1 && c.ms > c.dur * 0.5)) listenClose();
  }
  if (!listen.cur && isSong(it)) listen.cur = { item: it, start: Date.now(), last: Date.now(), ms: 0, dur: it.duration_ms || 1 };
  if (listen.cur) {
    Object.assign(listen.cur, { pos, playing: !!pb.is_playing });
    if (it.album?.name) listen.cur.item = it;  // Spotify's full details, once they are here
    if (now - listen.savedAt > 15000 && listen.cur.ms >= 5000) { listen.savedAt = now; store.set('listenNow', listenRec()); }
  }
}
function listenSplit() {  // midnight between two weeks: each week keeps its own part of the song
  const c = listen.cur; if (!c || c.ms < 5000) return Promise.resolve();
  const r = listenRec();
  Object.assign(c, { start: Date.now(), last: Date.now(), ms: 0, cont: true });
  return DB.add([r]);
}
async function listenBackfill() {  // plays Spotify knows of and Adraxz didn't see
  const r = await apiPage('/me/player/recently-played?limit={n}', 50);
  const list = (r.items || []).filter((i) => isSong(i.track)).map((i) => ({ it: i.track, p: Date.parse(i.played_at) })).sort((a, b) => a.p - b.p);
  if (!list.length) return;
  const known = await DB.load(list[0].p - 864e5);
  if (listen.cur) known.push(listenRec());
  const add = [];
  list.forEach(({ it, p }, i) => {
    const k = songKey(it.name, it.artists?.[0]?.name);
    if (known.some((x) => (x.id === it.id || songKey(x.n, x.ar?.[0]) === k) && (x.p === p || (p >= x.t - 120000 && p <= Math.max(x.e, x.t + x.ms) + 120000)))) return;
    if (Date.now() - p < 90000) return;  // still being counted, or about to be
    // Spotify gives no listening time: at most the song's length, and never more than the time since the song before it
    const ms = Math.min(it.duration_ms, i ? p - list[i - 1].p : it.duration_ms);
    if (ms >= 5000) add.push({ ...playRec(it, p - ms, p, ms, 's'), p });
  });
  await DB.add(add);
}

/* ------------------------------------------------------------------ Weekly Diagnosis */
const DAY = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const weekStart = (d) => { const x = new Date(d); return new Date(x.getFullYear(), x.getMonth(), x.getDate() - ((x.getDay() + 6) % 7)); };  // Monday 00:00 here
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const weekKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const keyDate = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
function weekLabel(k, short) {
  const a = keyDate(k), b = addDays(a, 6), mon = (d) => d.toLocaleDateString('en-GB', { month: short ? 'short' : 'long' });
  return a.getMonth() === b.getMonth() ? `${a.getDate()}\u2013${b.getDate()} ${mon(b)}` : `${a.getDate()} ${mon(a)} \u2013 ${b.getDate()} ${mon(b)}`;
}
const hm = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; };
const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
const andList = (l) => (l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}`);

const weekly = { all: null, busy: false, week: null };
async function weeklyMeta() {
  weekly.loading ||= DB.reports().catch((e) => { weekly.loading = null; throw e; });
  weekly.all = await weekly.loading;
  return (weekly.all[userId()] ||= { since: 0, known: [], reports: {}, empty: {}, seen: '' });
}
const weeklySave = () => DB.save(weekly.all);

async function buildReport(from, to, meta, live) {
  const a = from.getTime(), b = to.getTime();
  const all = await DB.load(0);
  const recs = all.filter((r) => r.t >= a && r.t < b);
  const isPlay = (r) => !r.c && (r.ms >= 30000 || r.ms >= r.d * 0.9);  // Spotify's rule: a play is 30 seconds
  const plays = recs.filter(isPlay);
  if (!plays.length) return null;
  const group = (key, make) => {
    const m = new Map();
    recs.forEach((r) => { const k = key(r); if (!k) return; const g = m.get(k) || { ...make(r), ms: 0, plays: 0 }; g.ms += r.ms; if (isPlay(r)) g.plays++; m.set(k, g); });
    return [...m.values()].filter((g) => g.plays).sort((x, y) => y.plays - x.plays || y.ms - x.ms);
  };
  const songs = group((r) => songKey(r.n, r.ar[0]), (r) => ({ id: r.id, uri: r.uri, name: r.n, artists: r.ar.join(', '), album: r.al, img: r.im, dur: r.d }));
  const artists = group((r) => r.ar[0], (r) => ({ id: r.ai[0], name: r.ar[0] }));
  const albums = group((r) => r.ali || r.al, (r) => ({ id: r.ali, name: r.al, artist: r.ar[0], img: r.im }));
  const days = Array(7).fill(0), hours = Array(24).fill(0);
  recs.forEach((r) => { const d = new Date(r.t); days[(d.getDay() + 6) % 7] += r.ms; hours[d.getHours()] += r.ms; });
  const total = recs.reduce((s, r) => s + r.ms, 0), est = recs.filter((r) => r.src === 's');
  // new artists: not in earlier plays, nor among the artists Spotify listed as your favourites when tracking began
  const before = new Set([...(meta.known || []), ...all.filter((r) => r.t < a).map((r) => r.ai[0])]);
  const canTellNew = before.size > 0;
  const fresh = canTellNew ? artists.filter((x) => x.id && !before.has(x.id)) : [];
  // genres: Spotify lists them per artist, and not for everyone
  const tally = new Map(); let covered = 0, asked = 0;
  for (const x of artists.slice(0, 12)) {
    let info; try { info = await artistInfo(x.id); } catch { break; }
    asked++; x.img = info.img;
    if (info.g.length) { covered++; info.g.forEach((g) => tally.set(g, (tally.get(g) || 0) + x.ms)); }
  }
  const genre = [...tally].sort((x, y) => y[1] - x[1])[0];
  const pk = weekKey(addDays(from, -7)), p = meta.reports[pk];
  const r = { key: weekKey(from), live: !!live, total, plays: plays.length, songs: songs.slice(0, 30), nSongs: songs.length, artists: artists.slice(0, 10), nArtists: artists.length, album: albums[0] || null,
    days, hours, est: { n: est.length, ms: est.reduce((s, x) => s + x.ms, 0) }, canTellNew, fresh: fresh.slice(0, 8).map((x) => ({ id: x.id, name: x.name })), nFresh: fresh.length,
    freshMs: fresh.reduce((s, x) => s + x.ms, 0), genre: genre ? { name: genre[0], covered, asked } : null, genreAsked: asked,
    partial: meta.since > a ? meta.since : 0, prev: p ? { total: p.total, plays: p.plays, artist: p.artists[0]?.name, song: p.songs[0]?.name, nArtists: p.nArtists, partial: !!p.partial } : null, made: Date.now() };
  r.text = weekText(r);
  return r;
}

/* The description. Every phrase needs numbers behind it; a week with few plays says so. */
function weekText(r) {
  const top = r.artists[0], bySong = [...r.songs].sort((a, b) => b.ms - a.ms)[0];
  if (r.plays < 8) return `A quiet week: ${plural(r.plays, 'play')} so far, mostly ${top.name}. There isn\u2019t enough yet to describe your habits.`.replace(' so far', r.live ? ' so far' : '');
  const sum = (from, to) => r.hours.reduce((s, ms, h) => s + ((from < to ? h >= from && h < to : h >= from || h < to) ? ms : 0), 0) / r.total;
  const parts = [['late-night listening', sum(22, 5)], ['morning listening', sum(5, 12)], ['afternoon listening', sum(12, 17)], ['evening listening', sum(17, 22)]].sort((a, b) => b[1] - a[1]);
  const is = [];
  if (parts[0][1] >= 0.38) is.push(parts[0][0]);
  if ((r.days[5] + r.days[6]) / r.total >= 0.5) is.push('a busy weekend');
  if (r.songs.reduce((s, x) => s + (x.plays >= 3 ? x.plays : 0), 0) / r.plays >= 0.4) is.push('songs on repeat');
  if (r.canTellNew && r.freshMs / r.total >= 0.3) is.push('a run of new artists');
  else if (r.canTellNew && r.freshMs / r.total <= 0.12) is.push('familiar artists');
  if (r.genre && r.genre.covered >= 3 && is.length < 3) is.push(r.genre.name);
  const n = r.days.filter((x) => x >= 60000).length;
  const out = [is.length ? `Your week ${r.live ? 'so far is' : 'was'} defined by ${andList(is.slice(0, 3))}.` : `You listened on ${plural(n, 'day')} this week, to ${plural(r.nArtists, 'artist')}.`];
  const lead = bySong.ms / r.total >= 0.15 && bySong.plays >= 2;
  out.push(`${top.name} ${r.live ? 'is' : 'was'} your most-played artist${lead ? `, while ${bySong.name} ${r.live ? 'takes up most of' : 'dominated'} your listening time` : ` with ${plural(top.plays, 'play')}`}.`.replace('takes up most of', 'leads'));
  return out.join(' ');
}

/* Monday 00:00 (or the next start after it): finish last week's report, and say so once */
async function weeklyRun() {
  if (state.demo || weekly.busy || !userId()) return;
  weekly.busy = true;
  try {
    const meta = await weeklyMeta(), now = new Date(), cur = weekStart(now);
    if (!meta.since) {
      const ids = new Set();
      for (const range of ['medium_term', 'long_term']) { try { (await apiPage(`/me/top/artists?limit={n}&time_range=${range}`, 50)).items.forEach((x) => ids.add(x.id)); } catch (e) { if (e.busy) return; /* else: signed in before Adraxz asked for this */ } }
      meta.since = Date.now(); meta.known = [...ids];
      await weeklySave();
    }
    await listenSplitIfNew(cur);
    try { await listenBackfill(); } catch (e) { if (e.busy) return; }  // Spotify is busy: the next minute tries again
    let made = false;
    for (let w = weekStart(new Date(meta.since)); w < cur; w = addDays(w, 7)) {
      const k = weekKey(w);
      if (meta.reports[k] || meta.empty[k]) continue;
      const r = await buildReport(w, addDays(w, 7), meta);
      if (r) meta.reports[k] = r; else meta.empty[k] = 1;
      made = true;
    }
    if (made) { await weeklySave(); if (state.view?.name === 'diagnosis') render(); }
    weekly.week = weekKey(cur);
    weeklyPopup(meta, weekKey(addDays(cur, -7)));
  } finally { weekly.busy = false; }
}
const listenSplitIfNew = (cur) => (listen.cur && listen.cur.start < cur.getTime() ? listenSplit() : Promise.resolve());

function weeklyPopup(meta, key) {
  if (!meta.reports[key] || meta.seen >= key) return;
  const show = () => {
    if (document.hidden || meta.seen >= key) return;
    document.removeEventListener('visibilitychange', show);
    meta.seen = key; weeklySave();  // once per diagnosis, whatever you click
    const card = $('#weekly');
    card.classList.remove('out'); card.hidden = false;
    const close = () => { card.classList.add('out'); setTimeout(() => { card.hidden = true; }, 260); };
    $('#weeklyNo').onclick = close;
    $('#weeklyGo').onclick = () => { close(); if (npOpen) closeNP(); go({ name: 'diagnosis', week: key }); };
  };
  if (document.hidden) document.addEventListener('visibilitychange', show); else show();
}

VIEWS.diagnosis = async ({ week }) => {
  const kind = '<div class="kind">Weekly Diagnosis</div>';
  if (state.demo) return `<div class="dg">${kind}<h1>Your week in music</h1><p class="dg-text">Connect Spotify and Adraxz starts counting what you play. It doesn\u2019t make up numbers for the sample music.</p></div>`;
  const meta = await weeklyMeta(), cur = weekStart(new Date()), curKey = weekKey(cur);
  const keys = Object.keys(meta.reports).sort().reverse();
  const key = week || keys[0] || curKey;
  const r = key === curKey ? await buildReport(cur, addDays(cur, 7), meta, true) : meta.reports[key];
  const next = addDays(cur, 7).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const others = keys.filter((k) => k !== key);
  const past = others.length ? `${secHead(r?.live === false && key !== keys[0] ? 'Other diagnoses' : 'Previous diagnoses')}<div class="dg-past">${others.map((k) => `<button data-week="${k}"><b>${weekLabel(k)}</b><small>${hm(meta.reports[k].total)} \u00b7 ${esc(meta.reports[k].artists[0].name)}</small></button>`).join('')}</div>` : '';
  if (!r) return `<div class="dg">${kind}<h1>${weekLabel(key)}</h1><p class="dg-text">Nothing counted yet this week. Play something and it shows up here. ${keys.length ? 'The next' : 'Your first'} diagnosis comes on ${next}.</p>${past}</div>`;

  const lk = 'l' + (++listSeq), five = r.songs.slice(0, 5);
  lists.set(lk, { tracks: r.songs, ctx: null });
  const s = r.songs[0], a = r.artists[0], p = r.prev, max = Math.max(...r.days, 1);
  const diff = p ? r.total - p.total : 0;
  const stat = (label, value, sub, open) => `<div class="dg-stat"${open ? ` data-open="${esc(open)}"` : ''}><small>${label}</small><b title="${esc(value)}">${esc(value)}</b><span>${esc(sub || '')}</span></div>`;
  const change = [];
  if (p && !r.live) {
    change.push(['Listening time', Math.abs(diff) < 60000 ? 'About the same' : `${hm(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'}`]);
    change.push(['Plays', r.plays === p.plays ? 'The same' : `${Math.abs(r.plays - p.plays).toLocaleString()} ${r.plays > p.plays ? 'more' : 'fewer'}`]);
    change.push(['Top artist', p.artist === a.name ? `Still ${a.name}` : `${p.artist} \u2192 ${a.name}`]);
    change.push(['Artists played', `${p.nArtists} \u2192 ${r.nArtists}`]);
  }
  const notes = [];
  if (r.partial) notes.push(`Adraxz started counting on ${new Date(r.partial).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}, so this week isn\u2019t complete.`);
  if (r.est.n) notes.push(`${plural(r.est.n, 'play')} (about ${hm(r.est.ms)}) came from Spotify\u2019s recently played list, from while Adraxz was closed. Their listening time is estimated.`);
  notes.push('Spotify shows apps only your last 50 plays, so a long time without Adraxz can leave gaps.');
  if (p?.partial) notes.push('The week before wasn\u2019t complete, so the comparison is rough.');
  return `<div class="dg">
    <div class="dg-head"><div>${kind}<h1>${weekLabel(key)}</h1></div>
      ${r.live ? `<span class="dg-live">So far. The diagnosis comes on ${next}</span>` : `<div class="dg-acts"><button class="pill line" data-week="${curKey}">This week so far</button><button class="pill line" data-weeklist="${key}">${r.playlist ? 'Open playlist' : 'Create playlist'}</button></div>`}</div>
    <p class="dg-text">${esc(r.text)}</p>
    <div class="dg-feature"><img src="${esc(s.img || fallbackArt(s.id))}" alt=""><div><small>Most played song</small><h2>${esc(s.name)}</h2><p>${esc(s.artists)}</p><p class="dim">${plural(s.plays, 'play')} \u00b7 ${hm(s.ms)}</p>
      <button class="pill white" data-weekplay="${lk}">${ICON.play} Play</button></div></div>
    <div class="dg-stats">
      ${stat('Listening time', hm(r.total), p && !r.live && Math.abs(diff) >= 60000 ? `${hm(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'} than the week before` : plural(r.plays, 'play'))}
      ${stat('Top artist', a.name, `${plural(a.plays, 'play')} \u00b7 ${hm(a.ms)}`, a.id && 'artist:' + a.id)}
      ${stat('Top album', r.album?.name || '\u2013', r.album ? `${r.album.artist} \u00b7 ${plural(r.album.plays, 'play')}` : '', r.album?.id && 'album:' + r.album.id)}
      ${stat('Top genre', r.genre ? r.genre.name : 'Not available', r.genre ? `Listed for ${r.genre.covered} of your top ${r.genre.asked} artists` : 'Spotify lists no genre for these artists')}
    </div>
    ${secHead('Listening activity')}
    <div class="dg-graph">${r.days.map((ms, i) => `<div title="${DAY[i]}: ${hm(ms)}"><small>${ms >= 60000 ? hm(ms) : ''}</small><i style="height:${ms ? Math.max(2, ms / max * 100).toFixed(1) : 0}%"${ms === max ? ' class="max"' : ''}></i><span>${DAY[i]}</span></div>`).join('')}</div>
    <div class="dg-cols"><div>${secHead('Top songs')}<div class="songs">${five.map((t, i) => `<div class="row dg-song" data-list="${lk}" data-i="${i}" data-id="${esc(t.id)}"><div class="num">${i + 1}</div><img src="${esc(t.img || fallbackArt(t.id))}" alt=""><div class="dg-two"><b>${esc(t.name)}</b><small>${esc(t.artists)}</small></div><div class="r-dur">${plural(t.plays, 'play')}</div></div>`).join('')}</div></div>
      <div>${secHead('Top artists')}<div class="songs">${r.artists.slice(0, 5).map((x, i) => `<div class="dg-song dg-artist"${x.id ? ` data-open="artist:${esc(x.id)}"` : ''}><div class="num">${i + 1}</div><img src="${esc(x.img || fallbackArt(x.id || x.name))}" alt=""><div class="dg-two"><b>${esc(x.name)}</b><small>${hm(x.ms)}</small></div><div class="r-dur">${plural(x.plays, 'play')}</div></div>`).join('')}</div></div></div>
    ${secHead('New artists')}
    ${!r.canTellNew ? '<div class="dg-text dim">Adraxz needs an earlier week to know who is new to you.</div>' : r.nFresh ? `<div class="dg-new">${r.fresh.map((x) => `<button data-open="artist:${esc(x.id)}">${esc(x.name)}</button>`).join('')}${r.nFresh > r.fresh.length ? `<span>and ${r.nFresh - r.fresh.length} more</span>` : ''}</div>` : '<div class="dg-text dim">No artist you hadn\u2019t played before.</div>'}
    ${change.length ? `${secHead('Compared with the week before')}<div class="dg-change">${change.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div>` : r.live ? '' : `${secHead('Compared with the week before')}<div class="dg-text dim">There is no earlier diagnosis to compare with yet.</div>`}
    ${past}
    <p class="dg-notes">${notes.map(esc).join(' ')}</p></div>`;
};

async function weekPlaylist(key) {
  const meta = await weeklyMeta(), r = meta.reports[key]; if (!r) return;
  if (r.playlist) return go({ name: 'detail', kind: 'playlist', id: r.playlist });
  try {
    const p = await makePlaylist(`Weekly Diagnosis ${weekLabel(key, true)}`);
    const body = { uris: r.songs.map((t) => t.uri) };
    try { await api(`/playlists/${p.id}/items`, { method: 'POST', body }); } catch (e) {
      if (![400, 403, 404, 405].includes(e.status)) throw e;
      await api(`/playlists/${p.id}/tracks`, { method: 'POST', body });
    }
    r.playlist = p.id; await weeklySave();
    delete cache.playlists; toast(`Created a playlist with your ${plural(r.songs.length, 'most-played song')}`); render();
  } catch (e) { handleErr(e); }
}
function weeklyStart() {  // after signing in
  const left = store.get('listenNow');  // the song that played when Adraxz was closed
  if (left) DB.add([left]).then(() => { if (store.get('listenNow')?.t === left.t) store.del('listenNow'); }, () => {});
  setInterval(listenStep, 1000);
  window.addEventListener('pagehide', () => { if (listen.cur?.ms >= 5000) store.set('listenNow', listenRec()); });
  let backAt = Date.now();
  setTimeout(weeklyRun, 4000);
  setInterval(() => {
    if (weekly.week !== weekKey(weekStart(new Date()))) weeklyRun();
    else if (Date.now() - backAt > 36e5) { backAt = Date.now(); listenBackfill().catch(() => {}); }
  }, 60000);
}

/* ------------------------------------------------------------------ chrome & events */
let toastT;
let lastToast = { msg: '', at: 0 };
function toast(msg) {
  if (msg === lastToast.msg && Date.now() - lastToast.at < 5000) return;  // the same message again: don't flash it
  lastToast = { msg, at: Date.now() };
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 3200);
}

function openConnect() {
  $('#clientId').value = store.get('clientId') || '';
  $('#connect').hidden = false;
  setTimeout(() => $('#clientId').focus(), 30);
}

function openExternal(url) { if (host()) host().open_url(url); else window.open(url, '_blank'); }

function bind() {
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    $('#q').value = ''; go({ name: b.dataset.tab });
    if (b.dataset.tab === 'search') $('#q').focus();
  });
  $('#sidePl').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    $('#q').value = '';
    if (b.dataset.liked) return go({ name: 'library', sub: 'songs' });
    const [kind, ...rest] = b.dataset.open.split(':');
    go({ name: 'detail', kind, id: rest.join(':') });
  });

  let qT;
  $('#q').addEventListener('input', (e) => {
    clearTimeout(qT);
    const q = e.target.value.trim();
    qT = setTimeout(() => go(q ? { name: 'search', q } : { name: state.tab }), q ? 320 : 0);
  });

  $('#content').addEventListener('click', (e) => {
    const t = e.target;
    const wk = t.closest('[data-week]');
    if (wk) return go({ name: 'diagnosis', week: wk.dataset.week });
    const wl = t.closest('[data-weeklist]');
    if (wl) { wl.disabled = true; return weekPlaylist(wl.dataset.weeklist).finally(() => { wl.disabled = false; }); }
    const wp = t.closest('[data-weekplay]');
    if (wp) return playFromList(wp.dataset.weekplay, 0);
    const pc = t.closest('[data-playctx]');
    if (pc) { e.stopPropagation(); return playCtx(pc.dataset.playctx, !!pc.dataset.shuffle); }
    const row = t.closest('.row');
    if (row) return playFromList(row.dataset.list, +row.dataset.i);
    const act = t.closest('[data-action]');
    if (act?.dataset.action === 'create') return createPlaylist();
    if (act?.dataset.action === 'dj') return djStart();
    if (act?.dataset.action === 'heroplay') { if (state.pb?.item) return cmd.toggle(); const c = t.closest('#content').querySelector('[data-playctx]'); if (c) return playCtx(c.dataset.playctx); return; }
    const see = t.closest('[data-go]');
    if (see) { go({ name: see.dataset.go }); if (see.dataset.go === 'search') $('#q').focus(); return; }
    const mix = t.closest('[data-mix]');
    if (mix) return playMix(mix.dataset.mix);
    if (t.closest('[data-liked]')) return go({ name: 'library', sub: 'songs' });
    const lib = t.closest('[data-lib]');
    if (lib) return go({ name: 'library', sub: lib.dataset.lib });
    if (act?.dataset.action === 'back') { const q = $('#q').value.trim(); return go(q ? { name: 'search', q } : { name: state.tab }); }
    const open = t.closest('[data-open]');
    if (open) {
      const [kind, ...rest] = open.dataset.open.split(':');
      const im = open.querySelector('img');
      flipFrom = im ? { r: im.getBoundingClientRect(), at: Date.now() } : null;
      return go(kind === 'artist' ? { name: 'artist', id: rest.join(':') } : { name: 'detail', kind, id: rest.join(':') });
    }
  });

  P.play.onclick = cmd.toggle; P.next.onclick = cmd.next; P.prev.onclick = cmd.prev;
  P.shuffle.onclick = cmd.shuffle; P.repeat.onclick = cmd.repeat; P.mute.onclick = cmd.mute;
  P.like.onclick = toggleLike; P.devices.onclick = toggleDevices;
  $('#pQueue').onclick = toggleQueue;
  $('#queue').addEventListener('click', (e) => { const d = e.target.closest('[data-drop]'); if (d) { e.stopPropagation(); smartRemove(d.dataset.drop); } });
  $('#devices').addEventListener('click', (e) => { const d = e.target.closest('[data-dev]'); if (d) transferTo(d.dataset.dev); });

  $('#wMin').onclick = () => host()?.minimize();
  $('#wMax').onclick = () => host()?.toggle_maximize();
  $('#wClose').onclick = () => (host() ? host().close() : window.close());
  $('.top').addEventListener('dblclick', (e) => { if (e.target.classList.contains('top')) host()?.toggle_maximize(); });

  $('#connectPill').onclick = openConnect;
  $('#brand').onclick = () => toggleSettings();
  bindSettings();
  bindNP();
  document.querySelectorAll('[data-ext]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); openExternal(a.dataset.ext); }; });
  $('#copyRedirect').onclick = async () => { try { await navigator.clipboard.writeText(REDIRECT); toast('Redirect URI copied'); } catch { toast(REDIRECT); } };
  $('#connect').addEventListener('click', (e) => { if (e.target.id === 'connect' || e.target.hasAttribute('data-close')) $('#connect').hidden = true; });
  const connect = () => {
    const id = $('#clientId').value.trim();
    if (!/^[0-9a-f]{32}$/i.test(id)) { toast('That does not look like a Client ID (32 letters and numbers)'); return; }
    store.set('clientId', id); login();
  };
  $('#doConnect').onclick = connect;
  $('#clientId').addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#settings, #gear, #brand, .modal, .toast')) closeSettings();
    if (!e.target.closest('#devices, #pDevices')) $('#devices').hidden = true;
    if (!e.target.closest('#queue, #pQueue')) $('#queue').hidden = true;
  });
  document.addEventListener('keydown', (e) => {
    const typing = /INPUT|TEXTAREA/.test(document.activeElement?.tagName);
    if (e.key === 'Escape') {
      if (npOpen && !typing && $('#connect').hidden) { closeNP(); return; }
      closeSettings(); $('#devices').hidden = true; $('#queue').hidden = true; $('#connect').hidden = true;
      if (typing) document.activeElement.blur();
    }
    if (typing) return;
    if (e.code === 'Space') { e.preventDefault(); cmd.toggle(); }
    if ((e.ctrlKey && e.key.toLowerCase() === 'f') || (e.ctrlKey && e.key.toLowerCase() === 'k') || e.key === '/') { e.preventDefault(); $('#q').focus(); }
    if (e.ctrlKey && e.key === 'ArrowRight') cmd.next();
    if (e.ctrlKey && e.key === 'ArrowLeft') cmd.prev();
    if (!e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'c' && state.pb?.item) toggleNP();
  });
  window.addEventListener('focus', syncPlayback);
}

/* ------------------------------------------------------------------ settings panel */
function toggleSettings() { $('#settings').hidden ? openSettings() : closeSettings(); }
function openSettings() { renderSettings(); $('#settings').hidden = false; $('#gear').classList.add('on'); }
function closeSettings() { $('#settings').hidden = true; $('#gear').classList.remove('on'); }

const glassToSlider = (a) => (0.9 - a) / 0.8;   // right = more see-through
const sliderToGlass = (f) => 0.9 - f * 0.8;

/* built-in player ------------------------------------------------------
   Spotify's own Web Playback SDK (the code behind open.spotify.com) runs in this
   page and shows up in Spotify as the device "Adraxz". Needs Premium and the
   'streaming' permission. Audio is decoded with Widevine inside WebView2. */
const web = { state: 'off', id: null, error: '', player: null, loading: null };
const hasStreaming = () => (store.get('token')?.scope || '').split(' ').includes('streaming');

function startWebPlayer() {
  if (web.loading) return web.loading;
  if (!settings.builtin || state.demo) { web.state = 'off'; return Promise.resolve(null); }
  if (web.state === 'ready') return Promise.resolve(web.id);
  if (web.player) return Promise.resolve(null); // failed earlier; Restart clears it
  if (!hasStreaming()) { web.state = 'reconnect'; return Promise.resolve(null); }
  web.state = 'starting'; web.error = '';
  web.loading = new Promise((resolve) => {
    const fail = (st, msg) => { web.state = st; web.error = msg || ''; web.id = null; resolve(null); refreshPlayerStatus(); };
    const create = () => {
      const p = new window.Spotify.Player({
        name: 'Adraxz',
        volume: (store.get('lastVolume') ?? 60) / 100,
        getOAuthToken: (cb) => { accessToken().then(cb, () => fail('reconnect', 'not signed in')); },
      });
      p.addListener('ready', ({ device_id }) => { web.id = device_id; web.state = 'ready'; web.error = ''; resolve(device_id); refreshPlayerStatus(); });
      p.addListener('not_ready', () => { web.id = null; web.state = 'starting'; refreshPlayerStatus(); });
      p.addListener('initialization_error', ({ message }) => fail('error', message));
      p.addListener('authentication_error', ({ message }) => fail('reconnect', message));
      p.addListener('account_error', ({ message }) => fail('premium', message));
      p.addListener('playback_error', ({ message }) => { web.error = message; toast('Couldn’t play that song: ' + message); });
      p.addListener('autoplay_failed', () => toast('Click anywhere in Adraxz to start the sound'));
      p.addListener('player_state_changed', () => { clearTimeout(syncT); syncT = setTimeout(syncPlayback, 800); });
      web.player = p;
      p.connect().then((ok) => { if (!ok) fail('error', 'Spotify’s player could not connect'); });
      setTimeout(() => { if (web.state === 'starting' && !web.id) fail('error', 'Spotify’s player did not answer'); }, 20000);
    };
    if (window.Spotify?.Player) return create();
    window.onSpotifyWebPlaybackSDKReady = create;
    const tag = document.createElement('script');
    tag.src = 'https://sdk.scdn.co/spotify-player.js';
    tag.onerror = () => { tag.remove(); web.player = null; fail('error', 'Couldn’t load Spotify’s player. Are you online?'); };
    document.head.appendChild(tag);
  }).finally(() => { web.loading = null; });
  refreshPlayerStatus();
  return web.loading;
}
function stopWebPlayer() {
  try { web.player?.disconnect(); } catch { /* already gone */ }
  Object.assign(web, { state: 'off', id: null, error: '', player: null });
}
// browsers only allow sound after a click; this tells the player one happened
document.addEventListener('pointerdown', () => { try { web.player?.activateElement(); } catch { /* old SDK */ } }, true);

async function playerStatus() { return { state: web.state, error: web.error }; }
function refreshPlayerStatus() { if (!$('#settings').hidden) renderPlayerStatus(); }
let pstatT = 0;
async function renderPlayerStatus() {
  clearTimeout(pstatT);
  const box = $('#pstat');
  const st = await playerStatus();
  if (state.demo) { box.className = 'pstat'; box.innerHTML = '<span>Connect Spotify to use it.</span>'; return; }
  const text = {
    ready: 'Ready. Music plays here as the device “Adraxz”, no Spotify app needed.',
    starting: 'Starting Spotify’s player...',
    reconnect: 'Reconnect Spotify once to let Adraxz play music itself.',
    premium: 'Playing in Adraxz needs Spotify Premium.',
    off: 'Off. Adraxz uses the Spotify app or another device.',
    error: `Not working: ${st.error || 'unknown error'}. Adraxz uses the Spotify app instead.`,
  }[st.state] || st.state;
  box.className = `pstat ${st.state === 'reconnect' ? 'login' : st.state === 'premium' ? 'error' : st.state}`;
  box.innerHTML = `<i class="dot"></i><span>${esc(text)}</span>` +
    (st.state === 'reconnect' ? '<button class="sbtn white" data-acct="preconnect">Reconnect</button>' : '') +
    (st.state === 'error' ? '<button class="sbtn" data-acct="prestart">Try again</button>' : '');
  if (!$('#settings').hidden && st.state === 'starting') pstatT = setTimeout(renderPlayerStatus, 1500);
}

function renderSettings() {
  renderPlayerStatus();
  document.querySelectorAll('.tgl[data-set]').forEach((t) => { t.checked = !!settings[t.dataset.set]; });
  document.querySelectorAll('#sizeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.size === settings.size));
  document.querySelectorAll('[data-seg]').forEach((g) => g.querySelectorAll('button').forEach((b) => b.classList.toggle('on', settings[g.dataset.seg] === b.dataset.v)));
  $('#accentRow').hidden = settings.theme !== 'custom';
  $('#accentPick').value = settings.accent;
  $('#bgImgRow').hidden = settings.bg !== 'image';
  setSlider($('#glassSlider'), glassToSlider(settings.glass));
  if (document.activeElement !== $('#discordId')) $('#discordId').value = settings.discordId || '';
  renderDiscordStatus();
  renderUpdate();
  host()?.app_version?.().then((v) => { $('#appVer').textContent = v; }).catch(() => {});
  const me = state.me;
  const acct = $('#acct');
  if (state.demo) {
    acct.innerHTML = `<div class="av">?</div><div class="who"><b>Not connected</b><small>Demo mode with sample music</small></div>
      <button class="sbtn white" data-acct="connect">Connect</button>`;
  } else {
    const name = me?.display_name || me?.id || 'Spotify user';
    const pic = pickImg(me?.images, 64);
    const plan = me?.product === 'premium' ? 'Spotify Premium' : me?.product ? 'Spotify Free (browse only)' : 'Spotify';
    acct.innerHTML = `${pic ? `<img class="av" src="${esc(pic)}" alt="">` : `<div class="av">${esc(name[0].toUpperCase())}</div>`}
      <div class="who"><b>${esc(name)}</b><small>${esc(plan)}</small>
        <small><a data-acct="refresh">Refresh library</a> · <a data-acct="client">Change Client ID</a></small></div>
      <button class="sbtn" data-acct="logout">Sign out</button>`;
  }
}

/* updates ------------------------------------------------------------
   Python compares Adraxz's files with the manifest on GitHub and downloads only the changed ones. */
let update = null;  // last check result
const mb = (n) => n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`;
function renderUpdate() {
  const btn = $('#updBtn'), stat = $('#updStat');
  $('#gear').classList.toggle('has-update', update?.status === 'available');
  if (!update) return;
  btn.disabled = update.status === 'checking' || update.status === 'installing' || update.status === 'restarting';
  btn.classList.toggle('white', update.status === 'available');
  btn.textContent = update.status === 'available' ? 'Update' : update.status === 'installing' ? 'Updating…' : 'Check for updates';
  stat.textContent = {
    checking: 'Checking…',
    current: `You have the newest version`,
    available: `Version ${update.version} is ready (${mb(update.size)})${update.notes ? ': ' + update.notes : ''}`,
    installing: 'Downloading the changed files…',
    restarting: `Restarting into ${update.version}…`,
  }[update.status] || update.message || '';
}
async function checkUpdate(quiet) {
  if (!host()?.check_update) return;
  if (!quiet) { update = { status: 'checking' }; renderUpdate(); }
  const r = await host().check_update();
  if (quiet && r.status !== 'available') return;  // stay silent at start-up unless there's news
  const isNew = r.status === 'available' && update?.status !== 'available';
  update = r; renderUpdate();
  if (quiet && isNew) toast(`Adraxz ${r.version} is ready. Open Settings to update`);
}
async function installUpdate() {
  update = { ...update, status: 'installing' }; renderUpdate();
  const r = await host().install_update();
  update = r.status === 'restarting' ? { ...update, ...r } : r; renderUpdate();
}

async function renderDiscordStatus() {
  const el = $('#discordStat');
  if (!settings.discord) { el.textContent = ''; return; }
  try { el.textContent = await host().discord_status(); } catch { el.textContent = ''; }
}

function bindSettings() {
  $('#gear').onclick = toggleSettings;
  $('#discordId').addEventListener('input', (e) => {
    const id = e.target.value.replace(/\D/g, '');
    if (id === settings.discordId) return;
    settings.discordId = id; saveSettings(); pushDiscord(true);
    setTimeout(renderDiscordStatus, 1500);
  });
  $('#updBtn').onclick = () => (update?.status === 'available' ? installUpdate() : checkUpdate(false));
  $('#discordHelp').onclick = (e) => { e.preventDefault(); try { host()?.open_url('https://discord.com/developers/applications'); } catch { /* preview */ } };
  $('#settings').addEventListener('click', (e) => {
    if (e.target.closest('[data-close-settings]')) return closeSettings();
    const a = e.target.closest('[data-acct]');
    if (a) {
      const act = a.dataset.acct;
      if (act === 'connect' || act === 'client') { closeSettings(); openConnect(); }
      if (act === 'logout') logout();
      if (act === 'preconnect') login();
      if (act === 'prestart') { stopWebPlayer(); startWebPlayer(); }
      if (act === 'refresh') { Object.keys(cache).forEach((k) => delete cache[k]); render(); syncPlayback(); toast('Library refreshed'); }
    }
    const sg = e.target.closest('[data-seg] button');
    if (sg) {
      const key = sg.parentElement.dataset.seg;
      if (key === 'bg' && sg.dataset.v === 'image' && !store.get('bgImage')) { $('#bgFile').click(); return; }
      settings[key] = sg.dataset.v;
      applyLook(); saveSettings(); renderSettings();
      if (key === 'albumLayout') render();
      return;
    }
    if (e.target.closest('#bgPick')) { $('#bgFile').click(); return; }
    const sz = e.target.closest('[data-size]');
    if (sz && settings.size !== sz.dataset.size) {
      settings.size = sz.dataset.size;
      applyLook(); saveSettings(); renderSettings();
      try { host()?.set_size(settings.size); } catch { /* preview */ }
    }
  });
  document.querySelectorAll('.tgl[data-set]').forEach((t) => t.addEventListener('change', () => {
    settings[t.dataset.set] = t.checked;
    saveSettings(); applyLook();
    if (t.dataset.set === 'onTop') { try { host()?.set_on_top(t.checked); } catch { /* preview */ } }
    if (t.dataset.set === 'widget') { try { host()?.set_widget(t.checked); } catch { /* preview */ } }
    if (t.dataset.set === 'lyrics' && npOpen) { LYR.key = null; renderPlayer(); }
    if (t.dataset.set === 'discord') { pushDiscord(true); setTimeout(renderDiscordStatus, 1500); }
    if (t.dataset.set === 'builtin') { t.checked ? startWebPlayer() : stopWebPlayer(); renderPlayerStatus(); }
  }));
  for (const id of ['djPill', 'npDjPill']) $('#' + id).onclick = (e) => { e.stopPropagation(); djSwitch(); };
  const vs = $('#djVoiceSel');
  const fillVoices = () => {
    const list = ('speechSynthesis' in window) ? speechSynthesis.getVoices() : [];
    const cur = djVoice()?.name || '';
    vs.innerHTML = list.map((v) => `<option${v.name === cur ? ' selected' : ''}>${esc(v.name)}</option>`).join('') || '<option>No voices</option>';
  };
  if ('speechSynthesis' in window) { fillVoices(); speechSynthesis.onvoiceschanged = fillVoices; }
  vs.onchange = () => {
    settings.djVoiceName = vs.value; saveSettings();
    const was = settings.djVoice; settings.djVoice = true;
    djSpeak("Hi, I'm your Adraxz DJ."); settings.djVoice = was;  // hear it once
  };
  $('#accentPick').addEventListener('input', (e) => { settings.accent = e.target.value; applyPalette(); });
  $('#accentPick').addEventListener('change', saveSettings);
  $('#bgFile').addEventListener('change', (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const im = new Image(), url = URL.createObjectURL(f);
    im.onload = () => {  // keep a smaller copy on this PC
      const s = Math.min(1, 1920 / Math.max(im.width, im.height));
      const c = document.createElement('canvas'); c.width = Math.round(im.width * s); c.height = Math.round(im.height * s);
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      try { store.set('bgImage', c.toDataURL('image/jpeg', 0.85)); } catch { toast('That picture is too big. Try a smaller one'); return; }
      settings.bg = 'image'; applyLook(); saveSettings(); renderSettings();
    };
    im.onerror = () => { URL.revokeObjectURL(url); toast('Adraxz can\u2019t open that picture'); };
    im.src = url;
  });
  makeSlider($('#glassSlider'), {
    onInput: (f) => { settings.glass = sliderToGlass(f); applyLook(); },
    onCommit: (f) => { settings.glass = sliderToGlass(f); applyLook(); saveSettings(); },
  });
}

async function restoreVolume() {
  const v = store.get('lastVolume');
  if (!settings.rememberVolume || v == null || !state.pb?.device) return;
  if (Math.abs((state.pb.device.volume_percent ?? v) - v) > 2) setVolume(v);
}

async function init() {
  applyLook();
  $('#redirectUri').textContent = REDIRECT;
  bind();
  // a shared copy of Adraxz can come with its owner's Client ID (adraxz-config.json next to Adraxz.exe)
  if (!store.get('clientId')) {
    try { const c = await (await fetch('/adraxz-config.json')).json(); if (c.clientId) store.set('clientId', c.clientId); } catch { /* none */ }
  }
  try { await handleCallback(); } catch (e) { toast(e.message); }
  await restoreNewestToken();
  state.demo = !store.get('token');
  $('#connectPill').hidden = !state.demo;
  if (state.demo) {
    demo.idx = 0;
    startDemo(DEMO.tracks[0]);
    state.pb.progress_ms = 72000;
    if (settings.rememberVolume && store.get('lastVolume') != null) state.pb.device.volume_percent = store.get('lastVolume');
  } else {
    api('/me').then((me) => { state.me = me; store.set('meId', me.id); if (!$('#settings').hidden) renderSettings(); updateWelcome(); }).catch(() => {});
    startWebPlayer();
    weeklyStart();
    await syncPlayback();
    restoreVolume();
    setInterval(() => { if (Date.now() - lastSyncAt >= syncEvery() - 150) syncPlayback(); }, 1000);
  }
  go({ name: state.tab });
  setInterval(tick, 250);
  document.body.classList.remove('booting');
  setTimeout(() => checkUpdate(true).catch(() => {}), 8000);  // look for updates once after start-up
  showJustUpdated();
}

// once, right after Adraxz updated itself
async function showJustUpdated() {
  const info = await host()?.just_updated?.().catch(() => null);
  if (!info) return;
  $('#updTitle').textContent = `Adraxz updated to ${info.version}`;
  $('#updNotes').textContent = info.notes || '';
  const card = $('#updated');
  card.hidden = false;
  const close = () => { card.hidden = true; };
  $('#updOk').onclick = close;
  setTimeout(close, 15000);
}

init();
