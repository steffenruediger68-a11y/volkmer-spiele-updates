/* LoopBande Server-Schutz (loopbande-schutz).
 * Ziel: https://loopbande-schutz.steffenruediger68.workers.dev
 * (Stand 30.12.2026 NICHT deployt – siehe README.md.)
 *
 * Zweck: servergeprüfte Rangliste (Songs/Pattern) + offene
 * Spiele als zweiter Kanal neben MQTT. Der Client fällt bei
 * jedem Fehler auf Handy/MQTT zurück; nichts hier blockiert
 * das Spiel.
 *
 * KV sparen: EIN Key 'lb-state-v1' mit {players, games,
 * anomalies}. GETs schreiben nie. Spieler werden nur als
 * SHA-256-Hash (Domain-Salz) gespeichert, die Spiele-ID
 * steht nirgends im State und nie in einer Antwort.
 *
 * Ehrliche Grenzen: Die Prüfsumme (checksum/Salt) steht in
 * der App, sie ist kein Geheimnis und kein echter Schutz
 * gegen einen entschlossenen Fälscher – sie hält nur
 * Zufalls-/Replay-Manipulation und unplausible Sprünge
 * (Sinken, Wachstum) aus der Rangliste. KV ist eventually
 * consistent: parallele Schreibzugriffe können sich
 * gegenseitig überschreiben (letzter gewinnt).
 */

const STATE_KEY = 'lb-state-v1';
const SERVICE = 'loopbande-schutz';
const SALT = ['lb', 'srv', '2026', 'pil', 'ot'].join('-');
const HASH_DOMAIN = 'loopbande-player-v1:';
const DAY_MS = 24 * 60 * 60 * 1000;
const GAME_TTL_MS = 3 * 60 * 1000; // offene Spiele < 3 Min.
const MAX_ANOMALIES = 100;
const MAX_NONCES = 20;
const MAX_RANKING = 100;
const MAX_GAMES = 200;
const MAX_PLAYERS_STORED = 2000;
const MAX_BODY_BYTES = 32768;
const GROWTH_WINDOW_MS = 60 * 60 * 1000;
const FIRST_MAX_SONGS = 20;
const FIRST_MAX_PATTERNS = 1000;
const GROWTH_MAX_SONGS = 5;
const GROWTH_MAX_PATTERNS = 300;

// Exakt derselbe Algorithmus wie im Client
// (loopbande-android/assets/server-schutz.js).
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
export function signSnapshot(r) {
  return checksum([r.player, r.songs, r.patterns, r.ts,
    r.nonce].join('|'));
}
export function signGame(g) {
  return checksum([g.sessionId, g.hostId, g.pattern,
    g.playerCount, g.ts, g.nonce].join('|'));
}
export function signClose(c) {
  return checksum([c.sessionId, c.hostId, 'close', c.ts,
    c.nonce].join('|'));
}

async function playerHash(player) {
  const data = new TextEncoder().encode(HASH_DOMAIN + player);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, '0')).join('');
}

// --- Rate-Limit best effort, in-memory pro IP/Isolate. ---
const rateMap = new Map();
export function __resetRateLimits() { rateMap.clear(); }
function rateLimited(request, method, now) {
  if (method === 'OPTIONS') return false;
  const ip = request.headers.get('cf-connecting-ip') ||
    (request.headers.get('x-forwarded-for') || '')
      .split(',')[0].trim() || 'unknown';
  const windowStart = Math.floor(now / 60000);
  const key = ip + '|' + windowStart;
  let entry = rateMap.get(key);
  if (!entry) {
    if (rateMap.size > 10000) rateMap.clear();
    entry = { post: 0, get: 0 };
    rateMap.set(key, entry);
  }
  if (method === 'POST') return ++entry.post > 60;
  if (method === 'GET') return ++entry.get > 240;
  return false;
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400'
};
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...CORS }
  });
}
function bad(error) { return json({ ok: false, error }, 400); }

// --- Validierungs-Helfer ---
const ID_RE = /^[A-Za-z0-9_-]+$/;
function isId(v, min, max) {
  return typeof v === 'string' && v.length >= min &&
    v.length <= max && ID_RE.test(v);
}
function isIntIn(v, min, max) {
  return Number.isInteger(v) && v >= min && v <= max;
}
function isStr(v, min, max) {
  return typeof v === 'string' && v.length >= min &&
    v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
}
function validTsNonceSig(body, now) {
  return typeof body.ts === 'number' && Number.isFinite(body.ts) &&
    body.ts > 0 && body.ts <= now + DAY_MS &&
    isId(body.nonce, 8, 64) &&
    typeof body.sig === 'string' && body.sig.length <= 64;
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' &&
      !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function emptyState() {
  return { players: {}, games: {}, anomalies: [] };
}
async function loadState(kv) {
  try {
    const raw = await kv.get(STATE_KEY);
    if (!raw) return emptyState();
    const s = JSON.parse(raw);
    return {
      players: s && s.players && typeof s.players === 'object'
        ? s.players : {},
      games: s && s.games && typeof s.games === 'object'
        ? s.games : {},
      anomalies: s && Array.isArray(s.anomalies)
        ? s.anomalies : []
    };
  } catch { return emptyState(); }
}
async function saveState(kv, state) {
  state.anomalies = state.anomalies.slice(-MAX_ANOMALIES);
  await kv.put(STATE_KEY, JSON.stringify(state));
}
// Anomalien enthalten NIE eine Spiele-/Host-/Session-ID.
function addAnomaly(state, now, kind, detail) {
  state.anomalies.push({ ts: now, kind, detail });
  state.anomalies = state.anomalies.slice(-MAX_ANOMALIES);
}
function pruneGames(state, now) {
  for (const [id, g] of Object.entries(state.games)) {
    if (!g || now - (g.updatedAt || 0) >= GAME_TTL_MS)
      delete state.games[id];
  }
  const ids = Object.keys(state.games);
  if (ids.length > MAX_GAMES) {
    ids.sort((a, b) =>
      (state.games[a].updatedAt || 0) -
      (state.games[b].updatedAt || 0));
    for (const id of ids.slice(0, ids.length - MAX_GAMES))
      delete state.games[id];
  }
}
function prunePlayers(state) {
  const keys = Object.keys(state.players);
  if (keys.length <= MAX_PLAYERS_STORED) return;
  keys.sort((a, b) =>
    (state.players[b].songs || 0) -
      (state.players[a].songs || 0) ||
    (state.players[b].updatedAt || 0) -
      (state.players[a].updatedAt || 0));
  for (const k of keys.slice(MAX_PLAYERS_STORED))
    delete state.players[k];
}

// --- Endpunkte ---
async function handleSnapshot(request, kv, now) {
  const body = await readBody(request);
  if (!body) return bad('invalid-json');
  if (!isId(body.player, 4, 64)) return bad('invalid-player');
  if (!isStr(body.name, 1, 24) || !body.name.trim())
    return bad('invalid-name');
  if (!isIntIn(body.songs, 0, 100000) ||
      !isIntIn(body.patterns, 0, 100000))
    return bad('invalid-counts');
  if (!validTsNonceSig(body, now)) return bad('invalid-meta');
  if (body.sig !== signSnapshot(body)) return bad('bad-sig');

  const hash = await playerHash(body.player);
  const state = await loadState(kv);
  const stored = state.players[hash] || null;

  // Replay: dieselbe Nonce je Spieler nur einmal zählen.
  if (stored && Array.isArray(stored.nonces) &&
      stored.nonces.includes(body.nonce)) {
    addAnomaly(state, now, 'replay',
      'duplicate nonce, songs=' + body.songs +
      ' patterns=' + body.patterns);
    await saveState(kv, state);
    return json({ ok: false, error: 'replay', already: true },
      409);
  }

  if (!stored) {
    // Erster Snapshot: unplausibel hoch = Wachstum.
    if (body.songs > FIRST_MAX_SONGS ||
        body.patterns > FIRST_MAX_PATTERNS) {
      addAnomaly(state, now, 'growth',
        'first songs=' + body.songs +
        ' patterns=' + body.patterns);
      await saveState(kv, state);
      return json({ ok: false, error: 'growth' }, 429);
    }
  } else {
    // Sinken wird nie still überschrieben: alter Stand
    // bleibt, Anomalie, 409 mit gespeichertem Stand.
    if (body.songs < stored.songs ||
        body.patterns < stored.patterns) {
      addAnomaly(state, now, 'decrease',
        'stored songs=' + stored.songs + ' patterns=' +
        stored.patterns + ', got songs=' + body.songs +
        ' patterns=' + body.patterns);
      stored.nonces = [...(stored.nonces || []), body.nonce]
        .slice(-MAX_NONCES);
      await saveState(kv, state);
      return json({ ok: false, error: 'decrease',
        stored: { songs: stored.songs,
          patterns: stored.patterns } }, 409);
    }
    // Wachstum: großer Sprung kurz nach letztem Stand.
    // Nonce wird NICHT verbraucht – der ehrliche Client
    // sendet denselben Snapshot später erneut, dann ist
    // der alte Stand älter und der Sprung plausibel.
    const age = now - (stored.updatedAt || 0);
    if (age < GROWTH_WINDOW_MS &&
        (body.songs - stored.songs > GROWTH_MAX_SONGS ||
         body.patterns - stored.patterns >
           GROWTH_MAX_PATTERNS)) {
      addAnomaly(state, now, 'growth',
        'stored songs=' + stored.songs + ' patterns=' +
        stored.patterns + ', got songs=' + body.songs +
        ' patterns=' + body.patterns +
        ', ageMs=' + Math.max(0, age));
      await saveState(kv, state);
      return json({ ok: false, error: 'growth' }, 429);
    }
  }

  const entry = {
    publicId: hash.slice(0, 12),
    name: body.name.trim().slice(0, 24),
    songs: body.songs,
    patterns: body.patterns,
    ts: body.ts,
    updatedAt: now,
    nonces: [...((stored && stored.nonces) || []), body.nonce]
      .slice(-MAX_NONCES)
  };
  state.players[hash] = entry;
  prunePlayers(state);
  await saveState(kv, state);
  return json({ ok: true, publicId: entry.publicId,
    stored: { songs: entry.songs, patterns: entry.patterns } });
}

function rankingEntries(state) {
  return Object.values(state.players)
    .map(p => ({ publicId: p.publicId, name: p.name,
      songs: p.songs, patterns: p.patterns, ts: p.ts }))
    .sort((a, b) => b.songs - a.songs ||
      b.patterns - a.patterns || b.ts - a.ts)
    .slice(0, MAX_RANKING);
}

function cleanPlayers(raw) {
  if (!Array.isArray(raw) || raw.length > 16) return null;
  const players = [];
  for (const pl of raw) {
    if (!pl || typeof pl !== 'object' || !isId(pl.id, 3, 64) ||
        !isStr(pl.name, 0, 24) ||
        !Array.isArray(pl.instruments) ||
        pl.instruments.length > 16) return null;
    const instruments = [];
    for (const inst of pl.instruments) {
      if (!inst || typeof inst !== 'object' ||
          !isId(inst.id, 1, 64) || !isStr(inst.name, 0, 40) ||
          !isStr(inst.icon, 0, 16)) return null;
      instruments.push({ id: inst.id, name: inst.name,
        icon: inst.icon });
    }
    players.push({ id: pl.id, name: pl.name, instruments });
  }
  return players;
}

async function handleOpenGame(request, kv, now) {
  const body = await readBody(request);
  if (!body) return bad('invalid-json');
  if (!isId(body.sessionId, 3, 40)) return bad('invalid-session');
  if (!isId(body.hostId, 3, 64)) return bad('invalid-host');
  if (!isStr(body.hostName, 0, 24)) return bad('invalid-host-name');
  if (!isStr(body.songName, 0, 60)) return bad('invalid-song-name');
  if (!isStr(body.genre, 0, 32) ||
      !isStr(body.genreName, 0, 40) ||
      !isStr(body.genreIcon, 0, 16)) return bad('invalid-genre');
  if (!isStr(body.playMode, 0, 20)) return bad('invalid-play-mode');
  if (!isIntIn(body.bpm, 30, 300)) return bad('invalid-bpm');
  if (typeof body.songMinutes !== 'number' ||
      !(body.songMinutes > 0) || body.songMinutes > 60)
    return bad('invalid-song-minutes');
  if (!isIntIn(body.pattern, 0, 100000) ||
      !isIntIn(body.patternTotal, 0, 100000))
    return bad('invalid-pattern');
  if (!isIntIn(body.playerCount, 0, 64) ||
      !isIntIn(body.maxPlayers, 1, 64))
    return bad('invalid-player-count');
  if (!isStr(body.appVersion, 0, 20) ||
      !isIntIn(body.versionCode, 0, 1000000000))
    return bad('invalid-version');
  const players = cleanPlayers(body.players);
  if (!players) return bad('invalid-players');
  if (!validTsNonceSig(body, now)) return bad('invalid-meta');
  if (body.sig !== signGame(body)) return bad('bad-sig');

  const state = await loadState(kv);
  pruneGames(state, now);
  const game = {
    sessionId: body.sessionId,
    hostId: body.hostId,
    hostName: body.hostName,
    songName: body.songName,
    genre: body.genre,
    genreName: body.genreName,
    genreIcon: body.genreIcon,
    playMode: body.playMode,
    bpm: body.bpm,
    songMinutes: body.songMinutes,
    pattern: body.pattern,
    patternTotal: body.patternTotal,
    playerCount: body.playerCount,
    maxPlayers: body.maxPlayers,
    full: !!body.full,
    alone: !!body.alone,
    players,
    appVersion: body.appVersion,
    versionCode: body.versionCode,
    ts: body.ts,
    updatedAt: now // Server-Zeit entscheidet über Ablauf.
  };
  state.games[game.sessionId] = game;
  pruneGames(state, now);
  await saveState(kv, state);
  return json({ ok: true, sessionId: game.sessionId,
    updatedAt: now });
}

async function handleCloseGame(request, kv, now) {
  const body = await readBody(request);
  if (!body) return bad('invalid-json');
  if (!isId(body.sessionId, 3, 40)) return bad('invalid-session');
  if (!isId(body.hostId, 3, 64)) return bad('invalid-host');
  if (!validTsNonceSig(body, now)) return bad('invalid-meta');
  if (body.sig !== signClose(body)) return bad('bad-sig');

  const state = await loadState(kv);
  pruneGames(state, now);
  const game = state.games[body.sessionId];
  if (!game) {
    // Schon abgelaufen/geschlossen: idempotent ok.
    return json({ ok: true, already: true });
  }
  if (game.hostId !== body.hostId) {
    addAnomaly(state, now, 'close-mismatch',
      'close attempted by non-host');
    await saveState(kv, state);
    return json({ ok: false, error: 'close-mismatch' }, 409);
  }
  delete state.games[body.sessionId];
  await saveState(kv, state);
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const now = Date.now();
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method;

    if (method === 'OPTIONS')
      return new Response(null, { status: 204, headers: CORS });
    if (rateLimited(request, method, now))
      return json({ ok: false, error: 'rate-limit' }, 429);

    const kv = env && env.LOOPBANDE ? env.LOOPBANDE : null;

    if (path === '/health') {
      if (method !== 'GET')
        return json({ ok: false, error: 'method' }, 405);
      return json({ ok: true, service: SERVICE, kv: !!kv });
    }

    const routes = {
      'POST /snapshot': () => handleSnapshot(request, kv, now),
      'GET /ranking': async () => json({ ok: true,
        entries: rankingEntries(await loadState(kv)) }),
      'POST /open-game': () => handleOpenGame(request, kv, now),
      'POST /close-game': () =>
        handleCloseGame(request, kv, now),
      'GET /open-games': async () => {
        const state = await loadState(kv);
        pruneGames(state, now); // nur im Speicher, kein Write
        const games = Object.values(state.games)
          .sort((a, b) => b.updatedAt - a.updatedAt);
        return json({ ok: true, games });
      },
      'GET /anomalies': async () => {
        const state = await loadState(kv);
        return json({ ok: true, anomalies: state.anomalies });
      }
    };
    const handler = routes[method + ' ' + path];
    if (!handler) {
      const known = Object.keys(routes)
        .some(k => k.endsWith(' ' + path));
      return json({ ok: false,
        error: known ? 'method' : 'not-found' },
        known ? 405 : 404);
    }
    if (!kv) {
      // Ohne KV: POSTs (und Daten-GETs) 503, Client fällt
      // auf Handy/MQTT zurück.
      return json({ ok: false, error: 'kv-missing' }, 503);
    }
    try {
      return await handler();
    } catch (e) {
      return json({ ok: false, error: 'internal' }, 500);
    }
  }
};
