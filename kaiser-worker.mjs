// Kaiser Server-Schutz (3.79, Volkmer: Highscores und
// Multiplayer auf Server, parallel weiter ueber die
// Handys/MQTT, falls etwas auffaellt).
// Cloudflare Worker + KV-Binding RANKING, Muster wie
// Kartellkoenig/ScanLegends. Worker-Name: kaiser-schutz
// URL: https://kaiser-schutz.steffenruediger68.workers.dev
//
// Endpunkte:
//  GET  /health   -> {ok, service, kv}
//  POST /highscore Snapshot eines Spielers (geprueft:
//       ID, Punkte/Jahr/Staedte plausibel, Pruefsumme,
//       Replay Nonce/Zeit, Wachstumsdeckel). 429 =
//       spaeter erneut, Queue behaelt den Stand.
//  GET  /ranking  -> servergepruefte Liste (60 s Cache,
//       KV-Lesen sparen). Leer = Client nutzt MQTT/lokal.
//  POST /move     letzter Async-Zug je Partie/Absender
//       (KV-sparend: ein Datensatz, wird ersetzt).
//       Auffaelligkeiten: gleiche Seq anderer Hash,
//       Seq-Luecke, aeltere Seq (Replay), fremder
//       Absender in bekannter Partie -> anomaly im
//       Datensatz + Antwort, nichts still ueberschrieben
//       (Konflikt-Zug wird NICHT gespeichert).
//  GET  /moves?to=XXXX-XXXX -> letzte Zuege an mich
//       (Fallback, wenn MQTT einen Zug verloren hat).
//
// Ehrliche Grenze: Pruefsumme steht in der App, kein
// Geheimnis, keine Keys. KV-Free-Rahmen schonen:
// unveraenderter Highscore/Zug = kein KV-Schreiben.
const SALT = 'kaiser-srv-2026-pilot';
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
export function signHighscore(r) {
  return checksum([r.player, r.points, r.rank, r.year,
    r.cities, r.mode, r.ts, r.nonce].join('|'));
}
export function signMove(r) {
  return checksum([r.session, r.from, r.to, r.seq,
    r.hash, r.ts, r.nonce].join('|'));
}
const ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
function intIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
export function validateHighscore(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Snapshot';
  if (!ID_RE.test(String(r.player || '')))
    return 'Spieler ungültig';
  if (!intIn(r.points, 0, 1000000))
    return 'Punkte unplausibel';
  if (!intIn(r.year, 1700, 2100)) return 'Jahr unplausibel';
  if (!intIn(r.cities, 0, 10000)) return 'Städte unplausibel';
  if (!r.ts || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if (r.sig !== signHighscore(r)) return 'Prüfsumme falsch';
  return '';
}
// Erster Stand: ehrlich wenige tausend Punkte (Formel
// Staedte*50+Maerkte*5+Muehlen*8+Bauten+Land/500+
// Geld/2000+Bevoelkerung/100), 100.000 laesst Bestand
// sicher herein und stoppt den Millionen-Start.
// Wachstum: 1.000 sofort, darueber zeitabhaengig.
export const FIRST_MAX_POINTS = 100000;
export function growthAllowed(prev, r, nowMs) {
  if (!prev) return r.points <= FIRST_MAX_POINTS;
  const best = Math.max(prev.points || 0, prev.maxPoints || 0);
  if (r.points <= best) return true;
  const days = Math.max(0,
    (nowMs - (prev.updated || nowMs)) / 86400000);
  return r.points - best <= 1000 + Math.max(10000, best) * days;
}
export function validateMove(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Zug';
  if (!/^[A-Za-z0-9-]{8,80}$/.test(String(r.session || '')))
    return 'Partie ungültig';
  if (!ID_RE.test(String(r.from || '')) ||
      !ID_RE.test(String(r.to || '')))
    return 'Spieler ungültig';
  if (r.from === r.to) return 'Absender gleich Empfänger';
  if (!intIn(r.seq, 1, 1000000)) return 'Seq unplausibel';
  if (!/^[0-9a-f]{16}$/.test(String(r.hash || '')))
    return 'Hash ungültig';
  if (typeof r.payload !== 'string' ||
      r.payload.length > 60000) return 'Payload unplausibel';
  if (!r.ts || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if (r.sig !== signMove(r)) return 'Prüfsumme falsch';
  return '';
}
// Auffaelligkeit eines neuen Zugs gegen den gespeicherten.
export function moveAnomaly(prev, r) {
  if (!prev) return '';
  if (r.seq === prev.seq && r.hash !== prev.hash)
    return 'gleiche Seq, anderer Inhalt';
  if (r.seq < prev.seq) return 'ältere Seq (Replay)';
  if (r.seq > prev.seq + 1)
    return 'Seq-Lücke: ' + prev.seq + ' -> ' + r.seq +
      ' (Zug verloren?)';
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
    return json({ok: true, service: 'kaiser-schutz', kv: true});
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
        points: p.points, maxPoints: p.maxPoints,
        rank: p.rank, year: p.year, cities: p.cities,
        mode: p.mode, updated: p.updated,
        anomalies: p.anomalies || 0});
    }
    entries.sort((a, b) => b.points - a.points);
    const body = {ok: true, serverChecked: true,
      entriesCount: entries.length,
      entries: entries.slice(0, 100)};
    rankingCache = {at: now, body};
    return json(body);
  }
  if (url.pathname === '/moves' && request.method === 'GET') {
    const to = url.searchParams.get('to') || '';
    if (!ID_RE.test(to))
      return json({ok: false, error: 'Spieler ungültig'}, 400);
    const list = await kv.list({prefix: 'move:'});
    const moves = [];
    for (const k of list.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      let m;
      try { m = JSON.parse(raw); } catch (e) { continue; }
      if (m.to === to) moves.push(m);
    }
    moves.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return json({ok: true, moves: moves.slice(-20)});
  }
  if ((url.pathname === '/highscore' ||
       url.pathname === '/move') && request.method === 'POST') {
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 70000)
      return json({ok: false, error: 'zu groß'}, 413);
    let r;
    try { r = await request.json(); } catch (e) {
      return json({ok: false, error: 'kein JSON'}, 400);
    }
    const now = Date.now();
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (ip && !rateOk('ip:' + ip, 60, now))
      return json({ok: false, error: 'zu viele Anfragen'}, 429);
    if (url.pathname === '/highscore') {
      const problem = validateHighscore(r, now);
      if (problem) return json({ok: false, error: problem}, 400);
      if (!rateOk('hs:' + r.player, 12, now))
        return json({ok: false, error: 'zu viele Snapshots'}, 429);
      const key = 'player:' + r.player;
      const raw = await kv.get(key);
      const prev = raw ? JSON.parse(raw) : null;
      if (prev && (r.nonce === prev.lastNonce ||
          r.ts < (prev.snapshotTs || 0)))
        return json({ok: false, anomaly: 'Replay',
          error: 'Snapshot schon gezählt'}, 409);
      if (!growthAllowed(prev, r, now))
        return json({ok: false, anomaly: 'Wachstum unplausibel',
          error: 'Wachstum unplausibel, später erneut'}, 429);
      const name = cleanName(r.name, prev && prev.name);
      if (prev && prev.points === r.points &&
          prev.year === r.year && prev.cities === r.cities &&
          prev.name === name && prev.mode === r.mode)
        return json({ok: true, counted: false, unchanged: true,
          points: prev.points, maxPoints: prev.maxPoints});
      const p = {name, points: r.points,
        maxPoints: Math.max(prev ? prev.maxPoints || 0 : 0,
          r.points),
        rank: cleanName(r.rank, ''), year: r.year,
        cities: r.cities, mode: cleanName(r.mode, ''),
        updated: now, snapshotTs: r.ts, lastNonce: r.nonce,
        anomalies: prev ? prev.anomalies || 0 : 0};
      await kv.put(key, JSON.stringify(p));
      rankingCache = {at: 0, body: null};
      return json({ok: true, counted: true, points: p.points,
        maxPoints: p.maxPoints});
    }
    // /move
    const problem = validateMove(r, now);
    if (problem) return json({ok: false, error: problem}, 400);
    if (!rateOk('move:' + r.from, 30, now))
      return json({ok: false, error: 'zu viele Züge'}, 429);
    const key = 'move:' + r.session + ':' + r.from;
    const raw = await kv.get(key);
    const prev = raw ? JSON.parse(raw) : null;
    if (prev && r.nonce === prev.lastNonce &&
        r.seq === prev.seq && r.hash === prev.hash)
      return json({ok: true, counted: false, unchanged: true});
    const anomaly = moveAnomaly(prev, r);
    if (anomaly && r.seq <= (prev ? prev.seq : 0)) {
      // Konflikt/Replay: NICHT speichern, nur melden und
      // im Datensatz zaehlen (ein KV-Schreiben, selten).
      if (prev) {
        prev.anomalies = (prev.anomalies || 0) + 1;
        prev.lastAnomaly = anomaly + ' Seq ' + r.seq;
        await kv.put(key, JSON.stringify(prev));
      }
      return json({ok: false, anomaly,
        error: 'Auffälligkeit: ' + anomaly}, 409);
    }
    const m = {session: r.session, from: r.from, to: r.to,
      seq: r.seq, hash: r.hash, payload: r.payload,
      ts: r.ts, lastNonce: r.nonce,
      anomalies: (prev ? prev.anomalies || 0 : 0) +
        (anomaly ? 1 : 0),
      lastAnomaly: anomaly || (prev ? prev.lastAnomaly || '' : '')};
    await kv.put(key, JSON.stringify(m));
    return json({ok: true, counted: true,
      anomaly: anomaly || undefined});
  }
  return json({ok: false, error: 'nicht gefunden'}, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
