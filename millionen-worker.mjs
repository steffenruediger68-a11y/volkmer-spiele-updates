// Millionen-Quiz Server-Schutz (1.29, 2026-12-30).
// Cloudflare Worker + KV-Binding RANKING, Muster wie
// ScanLegends/Kartellkönig. Worker-Name: millionen-quiz-schutz
// URL: https://millionen-quiz-schutz.steffenruediger68.workers.dev
// NICHT deployt (kein Deploy-Weg in dieser Umgebung) – siehe
// DEPLOY.md. Die App läuft parallel über MQTT/Handys weiter und
// sendet Ergebnisse in eine Queue, bis der Server antwortet.
//
// Was der Server prüft:
//  1. Highscore: Jedes Online-Ergebnis einzeln. Gewinn muss auf
//     der Gewinnleiter liegen (0 oder 50…1.000.000) und zur
//     besten Stufe passen, Sieg nur mit Million + Stufe 15.
//     Quotient = Gesamtgewinn ÷ Spiele rechnet der Server.
//     gameId-Dedupe (letzte 200 je Spieler) + Nonce = Replay-
//     Schutz: doppelt zählt nie.
//  2. Multiplayer-Spiegel: Der Gastgeber meldet Raum/Spielstand
//     (Teilnehmer, Stufe, Phase, Gewinne) parallel zu MQTT.
//     Widersprüche (anderer Gastgeber, Gewinn sinkt, Endstand
//     ändert sich, Ergebnis ≠ gespiegelter Endstand) werden als
//     Anomalie protokolliert und NICHT still überschrieben.
//  3. Rate-Limit pro Isolate, Rangliste 60 s gecacht, Raum-
//     Datensätze mit TTL – KV-Writes sparsam (Free-Rahmen).
// Ehrliche Grenze: Die Prüfsumme steht in der App, kein
// Geheimnis. Gefälschte plausible Einzelwerte kann ein
// entschlossener Angreifer bauen, aber nicht mehr per MQTT
// beliebige Summen setzen, nichts doppelt zählen lassen und
// Widersprüche zum Gastgeber-Spiegel fallen auf.
const SALT = ['mq', 'srv', '2026', 'pil', 'ot'].join('-');
export const LEVELS = [50, 100, 200, 300, 500, 1000, 2000, 4000,
  8000, 16000, 32000, 64000, 125000, 500000, 1000000];
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
function intIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
const ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
export function winningsPlausible(winnings, topLevel, won) {
  if (!intIn(topLevel, 0, 15)) return false;
  if (won) return winnings === 1000000 && topLevel === 15;
  if (winnings === 0) return true;
  if (LEVELS.indexOf(winnings) < 0) return false;
  // Gewinn darf die beste erreichte Stufe nicht übersteigen
  // (Aussteigen = Leiterwert, falsch = Sicherheitsstufe darunter).
  if (!topLevel) return false;
  return winnings <= LEVELS[topLevel - 1];
}
export function signResult(r) {
  return checksum([r.player, r.gameId, r.winnings, r.topLevel,
    r.won ? 1 : 0, r.players, r.ts, r.nonce].join('|'));
}
export function validateResult(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Ergebnis';
  if (!ID_RE.test(String(r.player || ''))) return 'Spieler ungültig';
  if (!/^[A-Za-z0-9-]{4,80}$/.test(String(r.gameId || '')))
    return 'Spiel-ID ungültig';
  if (!intIn(r.players, 1, 8)) return 'Spielerzahl unplausibel';
  if (!winningsPlausible(r.winnings, r.topLevel, !!r.won))
    return 'Gewinn/Stufe unplausibel';
  if (!r.ts || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if (r.sig !== signResult(r)) return 'Prüfsumme falsch';
  return '';
}
export function signRoom(r) {
  const ps = (r.players || []).map(p =>
    [p.id, p.alive ? 1 : 0, p.winnings == null ? '' : p.winnings,
     p.topLevel || 0].join(':')).join(',');
  return checksum([r.roomId, r.gameId, r.host, r.phase, r.level,
    ps, r.ts, r.nonce].join('|'));
}
export function validateRoom(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Raum';
  if (!ID_RE.test(String(r.host || ''))) return 'Gastgeber ungültig';
  if (!/^[A-Za-z0-9-]{4,80}$/.test(String(r.gameId || '')))
    return 'Spiel-ID ungültig';
  if (['lobby', 'question', 'reveal', 'final'].indexOf(r.phase) < 0)
    return 'Phase ungültig';
  if (!intIn(r.level, 0, 15)) return 'Stufe unplausibel';
  if (!Array.isArray(r.players) || r.players.length < 1 ||
      r.players.length > 8) return 'Teilnehmer unplausibel';
  const seen = {};
  for (const p of r.players) {
    if (!p || !ID_RE.test(String(p.id || '')) || seen[p.id])
      return 'Teilnehmer ungültig';
    seen[p.id] = 1;
    if (p.winnings != null &&
        !winningsPlausible(p.winnings, p.topLevel || 0,
          p.winnings === 1000000))
      return 'Teilnehmer-Gewinn unplausibel';
    if (!intIn(p.topLevel || 0, 0, 15)) return 'Teilnehmer-Stufe';
  }
  if (!seen[r.host]) return 'Gastgeber nicht im Raum';
  if (!r.ts || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if (r.sig !== signRoom(r)) return 'Prüfsumme falsch';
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
function cleanName(name, fallback) {
  return String(name || fallback || 'Spieler')
    .replace(/[<>&"'\u0000-\u001f]/g, '').slice(0, 24) || 'Spieler';
}
async function logAnomaly(kv, kind, detail, now) {
  // Sparsam: nur bei echtem Widerspruch, TTL 90 Tage.
  const key = 'anomaly:' + now + '-' +
    Math.random().toString(36).slice(2, 8);
  await kv.put(key, JSON.stringify({kind, detail, ts: now}),
    {expirationTtl: 90 * 24 * 3600});
}
let rankingCache = {at: 0, body: null};
export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return json({ok: true});
  const kv = env && env.RANKING;
  if (!kv) return json({ok: false,
    error: 'KV-Binding RANKING fehlt'}, 500);
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ok: true, service: 'millionen-quiz-schutz',
      kv: true});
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
        games: p.games, total: p.total,
        quotient: p.games ? Math.round(p.total / p.games) : 0,
        wins: p.wins, topLevel: p.topLevel, updated: p.updated});
    }
    entries.sort((a, b) => b.quotient - a.quotient ||
      b.total - a.total || b.games - a.games);
    const body = {ok: true, serverChecked: true,
      entriesCount: entries.length,
      entries: entries.slice(0, 100)};
    rankingCache = {at: now, body};
    return json(body);
  }
  if (url.pathname === '/anomalies' && request.method === 'GET') {
    const list = await kv.list({prefix: 'anomaly:'});
    const out = [];
    for (const k of list.keys.slice(-50)) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      try { out.push(JSON.parse(raw)); } catch (e) {}
    }
    return json({ok: true, anomalies: out});
  }
  if (url.pathname === '/result' && request.method === 'POST') {
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 8192) return json({ok: false, error: 'zu groß'}, 413);
    let r;
    try { r = await request.json(); } catch (e) {
      return json({ok: false, error: 'kein JSON'}, 400);
    }
    const now = Date.now();
    const problem = validateResult(r, now);
    if (problem) return json({ok: false, error: problem}, 400);
    if (!rateOk('res:' + r.player, 12, now))
      return json({ok: false, error: 'zu viele Ergebnisse'}, 429);
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (ip && !rateOk('ip:' + ip, 60, now))
      return json({ok: false, error: 'zu viele Anfragen'}, 429);
    // Abgleich mit Gastgeber-Spiegel, falls Endstand schon da:
    // Widerspruch wird protokolliert und nicht gezählt.
    const roomRaw = await kv.get('room:' + r.gameId);
    if (roomRaw) {
      let room = null;
      try { room = JSON.parse(roomRaw); } catch (e) {}
      if (room && room.phase === 'final') {
        const rp = (room.players || []).filter(
          p => p.id === r.player)[0];
        if (!rp || rp.winnings !== r.winnings) {
          await logAnomaly(kv, 'result-vs-room',
            {gameId: r.gameId, player: r.player,
             claimed: r.winnings,
             mirrored: rp ? rp.winnings : null}, now);
          return json({ok: false, anomaly: true,
            error: 'Widerspruch zum gespiegelten Endstand'}, 409);
        }
      }
    }
    const key = 'player:' + r.player;
    const raw = await kv.get(key);
    const prev = raw ? JSON.parse(raw) : null;
    if (prev && ((prev.counted || []).indexOf(r.gameId) >= 0 ||
        r.nonce === prev.lastNonce))
      return json({ok: false, counted: false,
        error: 'Ergebnis schon gezählt'}, 409);
    const p = prev || {games: 0, total: 0, wins: 0, topLevel: 0,
      counted: []};
    p.name = cleanName(r.name, p.name);
    p.games += 1;
    p.total += r.winnings;
    if (r.won) p.wins += 1;
    if (r.topLevel > p.topLevel) p.topLevel = r.topLevel;
    p.counted = (p.counted || []).concat([r.gameId]).slice(-200);
    p.lastNonce = r.nonce;
    p.updated = now;
    await kv.put(key, JSON.stringify(p));
    rankingCache = {at: 0, body: null};
    return json({ok: true, counted: true, games: p.games,
      total: p.total,
      quotient: Math.round(p.total / p.games)});
  }
  if (url.pathname === '/room' && request.method === 'POST') {
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 8192) return json({ok: false, error: 'zu groß'}, 413);
    let r;
    try { r = await request.json(); } catch (e) {
      return json({ok: false, error: 'kein JSON'}, 400);
    }
    const now = Date.now();
    const problem = validateRoom(r, now);
    if (problem) return json({ok: false, error: problem}, 400);
    if (!rateOk('room:' + r.host, 30, now))
      return json({ok: false, error: 'zu viele Raum-Meldungen'}, 429);
    const key = 'room:' + r.gameId;
    const raw = await kv.get(key);
    const prev = raw ? JSON.parse(raw) : null;
    if (prev) {
      if (r.nonce === prev.lastNonce || r.ts < (prev.ts || 0))
        return json({ok: false, error: 'Raum-Stand schon da'}, 409);
      const conflicts = [];
      if (prev.host !== r.host) conflicts.push('host-wechsel');
      if (prev.phase === 'final' && r.phase === 'final') {
        const before = {};
        (prev.players || []).forEach(p => { before[p.id] = p.winnings; });
        r.players.forEach(p => {
          if (before[p.id] !== p.winnings)
            conflicts.push('endstand-geaendert:' + p.id);
        });
      }
      const prevWin = {};
      (prev.players || []).forEach(p => { prevWin[p.id] = p.winnings; });
      r.players.forEach(p => {
        if (prevWin[p.id] != null && p.winnings != null &&
            p.winnings < prevWin[p.id])
          conflicts.push('gewinn-sinkt:' + p.id);
      });
      if (conflicts.length) {
        await logAnomaly(kv, 'room-conflict',
          {gameId: r.gameId, host: r.host, conflicts}, now);
        // Nicht still überschreiben: alter Stand bleibt.
        return json({ok: false, anomaly: true, conflicts,
          error: 'Widerspruch zum bisherigen Raum-Stand'}, 409);
      }
    }
    const rec = {roomId: String(r.roomId || '').slice(0, 40),
      gameId: r.gameId, host: r.host, phase: r.phase,
      level: r.level,
      players: r.players.map(p => ({id: p.id,
        name: cleanName(p.name), alive: !!p.alive,
        winnings: p.winnings == null ? null : p.winnings,
        topLevel: p.topLevel || 0})),
      ts: r.ts, lastNonce: r.nonce, updated: now};
    await kv.put(key, JSON.stringify(rec),
      {expirationTtl: 7 * 24 * 3600});
    return json({ok: true, mirrored: true, phase: r.phase,
      level: r.level});
  }
  return json({ok: false, error: 'nicht gefunden'}, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
