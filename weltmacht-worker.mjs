// Weltmacht Server (1.74): Highscores + Multiplayer parallel
// zum Handy/MQTT-Weg (Volkmer: „Ja. Aber parallel dazu soll es
// auch über die Handys laufen. Falls etwas auffällt“).
// Cloudflare Worker + KV-Binding RANKING, Free Tier.
// Worker-Name: weltmacht-schutz
// URL: https://weltmacht-schutz.steffenruediger68.workers.dev
//
// Highscore: Server prueft Plausibilitaet (Punkte/Jahr/Jahre/
// Land/Version), Wachstum gedeckelt, Replay-Schutz per Nonce,
// KV-Schreiben nur bei neuem Bestwert (KV sparen). MQTT-Liste
// bleibt Fallback/Vergleich, ehrliche Spieler verlieren bei
// Serverausfall nichts (Client-Queue + MQTT).
// Multiplayer: Spielzuege/Session-Ereignisse mit Sequenznummer
// + Hash zusaetzlich an den Server (gebatcht, ein KV-Schreiben
// je Batch/Session). Server erkennt doppelte Zuege (gleiche
// Sequenz), Widersprueche (gleiche Sequenz, anderer Hash),
// Luecken (verlorene Zuege) und abweichende Jahres-End-
// Zustaende; Auffaelligkeiten werden zurueckgemeldet und in
// der Session protokolliert, nie still ueberschrieben.
// Der Handy/MQTT-Stand gewinnt immer bei Konflikt.
// Session-Code wird nie gesendet, nur sein Hash.
// Ehrliche Grenze: Pruefsumme steht in der App, kein Geheimnis.
const SALT = ['wm', 'srv', '2026', 'par', 'allel'].join('-');
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
export const COUNTRIES = ['Deutschland', 'Frankreich',
  'Großbritannien', 'USA', 'Kanada', 'Brasilien', 'Russland',
  'Ukraine', 'Türkei', 'Saudi-Arabien', 'Indien', 'China',
  'Japan', 'Australien', 'Südafrika', 'Ägypten'];
function intIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
export function signHighscore(r) {
  return checksum([r.player, r.points, r.country, r.year,
    r.years, r.won ? 1 : 0, r.date, r.version, r.ts,
    r.nonce].join('|'));
}
export function validateHighscore(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Ergebnis';
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(String(r.player || '')))
    return 'Spieler ungültig';
  if (COUNTRIES.indexOf(r.country) < 0) return 'Land unplausibel';
  if (!intIn(r.points, 0, 5000)) return 'Punkte unplausibel';
  if (!intIn(r.year, 2026, 2060)) return 'Jahr unplausibel';
  if (!intIn(r.years, 0, 35)) return 'Jahre unplausibel';
  // Start 2026: Jahr und gespielte Jahre muessen zusammenpassen.
  if (Math.abs((r.year - 2026) - r.years) > 1)
    return 'Jahr/Jahre widersprüchlich';
  // Punkte-Deckel je Spielzeit (Startstaende bis ca. 900,
  // Sieg 1.700 oder 5 Eroberungen, Ende spaetestens 2060).
  if (r.points > 1200 + r.years * 200)
    return 'Punkte für Spielzeit unplausibel';
  if (r.won && r.points < 900) return 'Sieg unplausibel';
  if (!/^\d+\.\d+$/.test(String(r.version || '')))
    return 'Version unplausibel';
  if (!intIn(r.date, 1700000000000, nowMs + 10 * 60 * 1000))
    return 'Datum unplausibel';
  if (!r.ts || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if (r.sig !== signHighscore(r)) return 'Prüfsumme falsch';
  return '';
}
// Wachstum ueber den bisherigen Server-Beststand deckeln:
// ein ehrlich besseres Spiel darf sofort zaehlen (bis +1.500),
// darueber nur zeitabhaengig. Ueber Deckel = 429, Client-Queue
// behaelt das Ergebnis, MQTT-Liste zeigt es trotzdem.
export function growthAllowed(prev, r, nowMs) {
  if (!prev) return r.points <= 3000;
  const best = prev.points || 0;
  if (r.points <= best) return true;
  const days = Math.max(0, (nowMs - (prev.updated || nowMs)) /
    86400000);
  return r.points - best <= 1500 + 500 * days;
}
export const MP_TYPES = ['lobby', 'join', 'choose-country',
  'start', 'action', 'ready', 'year-end', 'state', 'leave'];
export function signMpEvent(e) {
  return checksum([e.session, e.player, e.seq, e.type, e.year,
    e.hash, e.ts, e.nonce].join('|'));
}
export function validateMpEvent(e, nowMs) {
  if (!e || typeof e !== 'object') return 'kein Ereignis';
  if (!/^[A-Za-z0-9.]{6,40}$/.test(String(e.session || '')))
    return 'Session ungültig';
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(String(e.player || '')))
    return 'Spieler ungültig';
  if (!intIn(e.seq, 1, 1000000)) return 'Sequenz ungültig';
  if (MP_TYPES.indexOf(e.type) < 0) return 'Typ ungültig';
  if (!intIn(e.year, 2026, 2060)) return 'Jahr unplausibel';
  if (!/^[A-Za-z0-9.]{4,40}$/.test(String(e.hash || '')))
    return 'Hash ungültig';
  if (!e.ts || e.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - e.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(e.nonce || '')))
    return 'Nonce ungültig';
  if (e.sig !== signMpEvent(e)) return 'Prüfsumme falsch';
  return '';
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS'}});
}
const rateBuckets = new Map();
function rateOk(key, limit, nowMs) {
  const minute = Math.floor(nowMs / 60000);
  const k = key + ':' + minute;
  const n = (rateBuckets.get(k) || 0) + 1;
  rateBuckets.set(k, n);
  if (rateBuckets.size > 10000) rateBuckets.clear();
  return n <= limit;
}
let rankingCache = {at: 0, body: null};
function cleanName(v, fallback) {
  return String(v || fallback || 'Spieler')
    .replace(/[<>&"'\u0000-\u001f]/g, '').slice(0, 24) ||
    'Spieler';
}
export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return json({ok: true});
  const kv = env && env.RANKING;
  if (!kv) return json({ok: false,
    error: 'KV-Binding RANKING fehlt'}, 500);
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ok: true, service: 'weltmacht-schutz',
      version: '1.74', kv: true});
  if (url.pathname === '/ranking' && request.method === 'GET') {
    const now = Date.now();
    if (rankingCache.body && now - rankingCache.at < 60000)
      return json(rankingCache.body);
    const list = await kv.list({prefix: 'player:'});
    const entries = [];
    for (const k of list.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      let p;
      try { p = JSON.parse(raw); } catch (e) { continue; }
      entries.push({player: k.name.slice(7), name: p.name,
        country: p.country, flag: p.flag, points: p.points,
        year: p.year, years: p.years, won: !!p.won,
        date: p.date, updated: p.updated});
    }
    entries.sort((a, b) => b.points - a.points ||
      (a.date || 0) - (b.date || 0));
    const body = {ok: true, serverChecked: true,
      entriesCount: entries.length,
      entries: entries.slice(0, 100)};
    rankingCache = {at: now, body};
    return json(body);
  }
  if (url.pathname === '/highscore' && request.method === 'POST') {
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 8192)
      return json({ok: false, error: 'zu groß'}, 413);
    let r;
    try { r = await request.json(); } catch (e) {
      return json({ok: false, error: 'kein JSON'}, 400);
    }
    const now = Date.now();
    const problem = validateHighscore(r, now);
    if (problem) return json({ok: false, error: problem}, 400);
    if (!rateOk('hs:' + r.player, 12, now))
      return json({ok: false, error: 'zu viele Ergebnisse'}, 429);
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (ip && !rateOk('ip:' + ip, 60, now))
      return json({ok: false, error: 'zu viele Anfragen'}, 429);
    const key = 'player:' + r.player;
    const raw = await kv.get(key);
    const prev = raw ? JSON.parse(raw) : null;
    if (prev && r.nonce === prev.lastNonce)
      return json({ok: false,
        error: 'Ergebnis schon gezählt'}, 409);
    if (!growthAllowed(prev, r, now))
      return json({ok: false,
        error: 'Wachstum unplausibel, später erneut'}, 429);
    // Kein neuer Bestwert: kein KV-Schreiben (Free-Rahmen).
    if (prev && r.points <= prev.points)
      return json({ok: true, counted: false, unchanged: true,
        points: prev.points});
    const p = {name: cleanName(r.name, prev && prev.name),
      country: r.country,
      flag: String(r.flag || '').slice(0, 8),
      points: r.points, year: r.year, years: r.years,
      won: !!r.won, date: r.date, version: r.version,
      updated: now, lastNonce: r.nonce};
    await kv.put(key, JSON.stringify(p));
    rankingCache = {at: 0, body: null};
    return json({ok: true, counted: true, points: p.points});
  }
  if (url.pathname === '/mp-events' && request.method === 'POST') {
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 65536)
      return json({ok: false, error: 'zu groß'}, 413);
    let body;
    try { body = await request.json(); } catch (e) {
      return json({ok: false, error: 'kein JSON'}, 400);
    }
    const events = body && Array.isArray(body.events)
      ? body.events.slice(0, 20) : [];
    if (!events.length)
      return json({ok: false, error: 'keine Ereignisse'}, 400);
    const now = Date.now();
    for (const e of events) {
      const problem = validateMpEvent(e, now);
      if (problem) return json({ok: false, error: problem}, 400);
    }
    const session = events[0].session;
    if (events.some(e => e.session !== session))
      return json({ok: false, error: 'Sessions gemischt'}, 400);
    if (!rateOk('mp:' + session, 30, now))
      return json({ok: false, error: 'zu viele Ereignisse'}, 429);
    const key = 'mp:' + session;
    const raw = await kv.get(key);
    const rec = raw ? JSON.parse(raw)
      : {events: [], lastSeq: {}, yearHash: {}, anomalies: [],
         updated: 0};
    const anomalies = [];
    let accepted = 0, duplicates = 0, changed = false;
    for (const e of events) {
      const seen = rec.events.filter(x =>
        x.player === e.player && x.seq === e.seq)[0];
      if (seen) {
        if (seen.hash === e.hash && seen.type === e.type) {
          duplicates++; // doppelt gemeldet, zaehlt nie doppelt
        } else {
          anomalies.push({kind: 'widerspruch', player: e.player,
            seq: e.seq, type: e.type, ts: now});
        }
        continue;
      }
      const last = rec.lastSeq[e.player] || 0;
      if (e.seq > last + 1)
        anomalies.push({kind: 'luecke', player: e.player,
          seq: e.seq, missing: e.seq - last - 1, ts: now});
      rec.lastSeq[e.player] = Math.max(last, e.seq);
      rec.events.push({player: e.player, seq: e.seq,
        type: e.type, year: e.year, hash: e.hash, ts: e.ts});
      accepted++; changed = true;
      if (e.type === 'year-end') {
        const yk = String(e.year);
        const known = rec.yearHash[yk];
        if (known && known.hash !== e.hash &&
            known.player !== e.player)
          anomalies.push({kind: 'zustand-widerspruch',
            player: e.player, year: e.year, ts: now});
        else if (!known)
          rec.yearHash[yk] = {hash: e.hash, player: e.player};
      }
    }
    if (anomalies.length) {
      rec.anomalies = rec.anomalies.concat(anomalies).slice(-50);
      changed = true;
    }
    rec.events = rec.events.slice(-200);
    if (changed) {
      rec.updated = now;
      await kv.put(key, JSON.stringify(rec));
    }
    return json({ok: true, accepted, duplicates, anomalies,
      lastSeq: rec.lastSeq});
  }
  if (url.pathname === '/mp-session' && request.method === 'GET') {
    const session = url.searchParams.get('session') || '';
    if (!/^[A-Za-z0-9.]{6,40}$/.test(session))
      return json({ok: false, error: 'Session ungültig'}, 400);
    const raw = await kv.get('mp:' + session);
    if (!raw) return json({ok: true, found: false,
      events: [], anomalies: []});
    const rec = JSON.parse(raw);
    return json({ok: true, found: true, events: rec.events,
      lastSeq: rec.lastSeq, yearHash: rec.yearHash,
      anomalies: rec.anomalies, updated: rec.updated});
  }
  return json({ok: false, error: 'nicht gefunden'}, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
