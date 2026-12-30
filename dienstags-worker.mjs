// Dienstags-Kuenstler Server-Schutz (Cloudflare Worker,
// kostenlos). Highscore + Multiplayer-Ergebnisse parallel
// zu MQTT/Handy: Gezählt wird nur, was als plausibles
// Einzelergebnis ankommt. Ehrlich: Prüfsumme ist kein
// Geheimnis (steht in der App), stoppt bequemes Fälschen.
// KV sparsam: je gezähltem Ergebnis Nonce + Spieler
// (+ Spiel-Fingerabdruck beim ersten Teilnehmer),
// Rate-Limit nur im Isolate, Anomalien nur bei echtem
// Widerspruch (Liste max. 100).
const SALT = ['dk', 'srv', '2026', 'par', 'allel'].join('-');
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
function participantsPart(list) {
  return (list || []).map(p => p.id + ':' + p.score)
    .sort().join(',');
}
export function signResult(r) {
  return checksum([r.player, r.gameId, r.nonce, r.ts,
    r.rounds, r.seconds, r.players, r.mode, r.score,
    r.won ? 1 : 0, r.correct, r.drawn, r.drawnOk, r.best,
    participantsPart(r.participants)].join('|'));
}
export function signEvent(e) {
  return checksum([e.player, e.type, e.gameId || '',
    e.seq || 0, e.ts, e.nonce].join('|'));
}
const ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
function intIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
export function validateResult(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Ergebnis';
  if (!ID_RE.test(String(r.player || '')))
    return 'Spieler ungültig';
  if (!/^[A-Za-z0-9-]{4,64}$/.test(String(r.gameId || '')))
    return 'Spiel ungültig';
  if (!/^[A-Za-z0-9-]{8,96}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if ([8, 16, 32].indexOf(r.rounds) < 0)
    return 'Runden unplausibel';
  if ([60, 90, 120].indexOf(r.seconds) < 0)
    return 'Zeit unplausibel';
  if (!intIn(r.players, 2, 32)) return 'Spielerzahl unplausibel';
  if (r.mode !== 'ffa' && r.mode !== 'teams')
    return 'Modus ungültig';
  // Punkte-Cap aus den Spielregeln: je Runde max. 150
  // (Raten 100 + 50 Zeitbonus; Zeichnen gedeckelt 100).
  const cap = r.rounds * 150;
  if (!intIn(r.score, 0, cap)) return 'Punkte unplausibel';
  if (!intIn(r.best, 0, cap) || r.best > r.score)
    return 'Bestleistung unplausibel';
  if (!intIn(r.correct, 0, r.rounds))
    return 'Tipps unplausibel';
  if (!intIn(r.drawn, 0, r.rounds) ||
      !intIn(r.drawnOk, 0, r.drawn))
    return 'Zeichnen unplausibel';
  if (typeof r.won !== 'boolean') return 'Sieg ungültig';
  if (r.won && r.score === 0) return 'Sieg ohne Punkte';
  if (!Array.isArray(r.participants) ||
      r.participants.length !== r.players)
    return 'Teilnehmer unplausibel';
  const seen = new Set();
  let me = null, maxOther = -1;
  for (const p of r.participants) {
    if (!p || !ID_RE.test(String(p.id || '')) ||
        !intIn(p.score, 0, cap) || seen.has(p.id))
      return 'Teilnehmer unplausibel';
    seen.add(p.id);
    if (p.id === r.player) me = p;
    else maxOther = Math.max(maxOther, p.score);
  }
  if (!me || me.score !== r.score)
    return 'Eigene Punkte widersprechen Teilnehmerliste';
  if (r.mode === 'ffa' && r.won && r.score < maxOther)
    return 'Sieg widerspricht Teilnehmerliste';
  // Ergebniszeit = Spielende, Upload darf später kommen
  // (Offline-Queue): bis 30 Tage alt, 10 min Zukunft.
  if (!Number.isInteger(r.ts) || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (r.sig !== signResult(r)) return 'Prüfsumme falsch';
  return '';
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS' } });
}
const rateBuckets = new Map();
const seqSeen = new Map();
export function _resetRateLimits() {
  rateBuckets.clear(); seqSeen.clear();
}
function rateLimited(player, limit, windowMs) {
  const nowMs = Date.now();
  const bucket = Math.floor(nowMs / windowMs);
  const key = player + ':' + bucket;
  const n = (rateBuckets.get(key) || 0) + 1;
  rateBuckets.set(key, n);
  if (rateBuckets.size > 5000) {
    for (const k of rateBuckets.keys())
      if (!k.endsWith(':' + bucket)) rateBuckets.delete(k);
  }
  return n > limit;
}
let hsCache = null;
async function readJson(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}
async function logAnomaly(kv, a) {
  // Sparsam: nur echte Widersprüche, Liste max. 100.
  const raw = await kv.get('anomalies:latest');
  const list = raw ? JSON.parse(raw) : [];
  list.unshift({ ts: Date.now(), kind: a.kind,
    player: a.player || '', gameId: a.gameId || '',
    detail: String(a.detail || '').slice(0, 120) });
  await kv.put('anomalies:latest',
    JSON.stringify(list.slice(0, 100)));
}
export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return json({ ok: true });
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ ok: true,
      service: 'dienstags-kuenstler-schutz', version: '1.27' });
  const kv = env.RANKING;
  if (!kv) return json({ ok: false, error: 'KV fehlt' }, 500);
  if (url.pathname === '/highscore' && request.method === 'GET') {
    if (hsCache && Date.now() - hsCache.at < 20000)
      return json(hsCache.body);
    const list = await kv.list({ prefix: 'player:' });
    const entries = [];
    for (const k of list.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const p = JSON.parse(raw);
      entries.push({ id: k.name.slice(7), name: p.name,
        points: p.points, wins: p.wins, games: p.games,
        correct: p.correct, drawnOk: p.drawnOk, best: p.best });
    }
    entries.sort((a, b) => b.points - a.points ||
      b.wins - a.wins);
    const body = { ok: true, serverChecked: true,
      entriesCount: entries.length,
      entries: entries.slice(0, 500) };
    hsCache = { at: Date.now(), body };
    return json(body);
  }
  if (url.pathname === '/anomalies' && request.method === 'GET') {
    const player = url.searchParams.get('player') || '';
    const raw = await kv.get('anomalies:latest');
    const list = raw ? JSON.parse(raw) : [];
    return json({ ok: true, anomalies: player
      ? list.filter(a => a.player === player) : list });
  }
  if (url.pathname === '/event' && request.method === 'POST') {
    // Multiplayer parallel: Einladungen/Züge werden gemeldet
    // und geprüft, aber nicht je Ereignis in KV geschrieben
    // (KV sparen). Sequenzlücke = möglicher verlorener Zug
    // -> Anomalie. Handy/MQTT bleibt der Spielweg.
    const e = await readJson(request, 4096);
    if (!e || !ID_RE.test(String(e.player || '')) ||
        ['invite', 'move', 'game-start', 'result']
          .indexOf(e.type) < 0 ||
        !/^[A-Za-z0-9-]{8,96}$/.test(String(e.nonce || '')) ||
        !Number.isInteger(e.ts) ||
        e.ts > Date.now() + 10 * 60 * 1000 ||
        Date.now() - e.ts > 30 * 24 * 3600 * 1000 ||
        e.sig !== signEvent(e))
      return json({ ok: false, error: 'Ereignis ungültig' }, 400);
    if (rateLimited(e.player, 600, 3600000))
      return json({ ok: false, error: 'zu viele Ereignisse' }, 429);
    let anomaly = '';
    if (e.gameId && Number.isInteger(e.seq) && e.seq > 0) {
      const k = e.player + ':' + e.gameId;
      const prev = seqSeen.get(k) || 0;
      if (prev && e.seq > prev + 1) {
        anomaly = 'seq-gap';
        await logAnomaly(kv, { kind: 'lost-move',
          player: e.player, gameId: e.gameId,
          detail: 'seq ' + prev + ' -> ' + e.seq });
      }
      if (e.seq > prev) seqSeen.set(k, e.seq);
      if (seqSeen.size > 5000) seqSeen.clear();
    }
    return json({ ok: true, anomaly });
  }
  if (url.pathname === '/anomaly' && request.method === 'POST') {
    const a = await readJson(request, 4096);
    if (!a || !ID_RE.test(String(a.player || '')) ||
        !/^[a-z-]{3,40}$/.test(String(a.kind || '')))
      return json({ ok: false, error: 'Anomalie ungültig' }, 400);
    if (rateLimited(a.player, 20, 3600000))
      return json({ ok: false, error: 'zu viele Meldungen' }, 429);
    await logAnomaly(kv, a);
    return json({ ok: true });
  }
  if (url.pathname === '/result' && request.method === 'POST') {
    const r = await readJson(request, 16384);
    if (!r) return json({ ok: false, error: 'kein JSON' }, 400);
    const problem = validateResult(r, Date.now());
    if (problem) {
      if (ID_RE.test(String(r.player || '')) &&
          !rateLimited('anom:' + r.player, 20, 3600000))
        await logAnomaly(kv, { kind: 'rejected-result',
          player: r.player, gameId: r.gameId,
          detail: problem });
      return json({ ok: false, error: problem }, 400);
    }
    const nonceKey = 'nonce:' + r.nonce;
    if (await kv.get(nonceKey))
      return json({ ok: false,
        error: 'Ergebnis schon gezählt' }, 409);
    if (rateLimited(r.player, 60, 3600000))
      return json({ ok: false,
        error: 'zu viele Ergebnisse' }, 429);
    // Spiel-Fingerabdruck: Widersprüche zwischen Teilnehmern
    // (andere Teilnehmerliste/Runden/Punkte desselben Spiels)
    // werden protokolliert, nicht still überschrieben.
    const gameKey = 'game:' + r.gameId;
    const rawGame = await kv.get(gameKey);
    const fingerprint = r.rounds + '|' + r.players + '|' +
      r.participants.map(p => p.id).sort().join(',');
    let anomaly = '';
    if (rawGame) {
      const g = JSON.parse(rawGame);
      if (g.fingerprint !== fingerprint) {
        anomaly = 'game-mismatch';
        await logAnomaly(kv, { kind: 'game-mismatch',
          player: r.player, gameId: r.gameId,
          detail: 'Teilnehmer/Runden widersprechen' });
      } else if (g.scores[r.player] != null &&
          g.scores[r.player] !== r.score) {
        await logAnomaly(kv, { kind: 'score-mismatch',
          player: r.player, gameId: r.gameId,
          detail: g.scores[r.player] + ' vs ' + r.score });
        return json({ ok: false,
          error: 'Punkte widersprechen früherer Meldung' }, 409);
      }
      g.scores[r.player] = r.score;
      await kv.put(gameKey, JSON.stringify(g),
        { expirationTtl: 60 * 86400 });
    } else {
      const scores = {}; scores[r.player] = r.score;
      await kv.put(gameKey, JSON.stringify(
        { fingerprint, scores }),
        { expirationTtl: 60 * 86400 });
    }
    await kv.put(nonceKey, '1', { expirationTtl: 60 * 86400 });
    const key = 'player:' + r.player;
    const raw = await kv.get(key);
    const p = raw ? JSON.parse(raw)
      : { name: 'Spieler', points: 0, wins: 0, games: 0,
          correct: 0, drawnOk: 0, best: 0 };
    p.name = String(r.name || p.name || 'Spieler')
      .replace(/[<>&"']/g, '').slice(0, 24) || 'Spieler';
    p.points += r.score;
    p.games += 1;
    if (r.won) p.wins += 1;
    p.correct += r.correct;
    p.drawnOk += r.drawnOk;
    p.best = Math.max(p.best, r.best);
    p.updated = Date.now();
    await kv.put(key, JSON.stringify(p));
    hsCache = null;
    return json({ ok: true, counted: true, anomaly,
      points: p.points, games: p.games, wins: p.wins });
  }
  return json({ ok: false, error: 'nicht gefunden' }, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
