// Paddle Duell Server (1.52, Cloudflare Worker, kostenlos).
// Highscores mit Prüfung + Multiplayer-Meldung parallel zum
// Handy-Weg (Volkmer: „parallel dazu soll es auch über die
// Handys laufen. Falls etwas auffällt“). Die Partie läuft
// über Handy/MQTT; hier kommen Start, Punktstände und Ende
// zusätzlich an und die Meldungen beider Handys werden
// verglichen. Widersprüche werden als Auffälligkeit
// protokolliert, nie still überschrieben: Der erste
// geprüfte Stand bleibt stehen.
// Ehrlich: Der Client bleibt manipulierbar, die Prüfsumme
// ist kein Geheimnis – sie stoppt bequemes Fälschen lokaler
// Werte, keinen entschlossenen Angreifer. Kein absoluter
// Schutz. Server weg = Spiel läuft, Ergebnisse warten in
// der Offline-Warteschlange der App, keine Sperre.
// KV sparsam: je Ergebnis Nonce + Spieler-Aggregat + Board
// (3 Schreibzugriffe), Match Start+Ende zusammengelegt,
// Rate-Limit nur im Isolate, Boards 20 s Isolate-Cache.
const SALT = ['pd', 'srv', '2026'].join('-');
const MODES = ['multi', 'computer', 'endless'];
const LEVELS = ['leicht', 'mittel', 'schwer'];
const ID_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const FUTURE_MS = 10 * 60 * 1000;
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
function canon(r) {
  return [r.gameId, r.playerId, r.oppId || '', r.mode,
    r.winScore, r.myScore, r.oppScore, r.maxRally,
    r.durationSec, r.level || '', r.obstacles ? 1 : 0,
    r.ts, r.nonce].join('|');
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status,
    headers: { 'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*' } });
}
const rate = new Map(); // playerId -> {n, reset} (Isolate)
function rateOk(id, nowMs) {
  const r = rate.get(id);
  if (!r || nowMs > r.reset) {
    rate.set(id, { n: 1, reset: nowMs + 3600000 });
    return true;
  }
  return ++r.n <= 60;
}
const boardCache = new Map(); // mode -> {ts, board}
async function noteAnomaly(env, kind, detail, gameId, playerId) {
  try {
    const raw = await env.PADDLE.get('anomalies:latest');
    const list = raw ? JSON.parse(raw) : [];
    list.unshift({ kind, detail: String(detail || '').slice(0, 200),
      gameId: String(gameId || ''), playerId: String(playerId || ''),
      ts: Date.now() });
    await env.PADDLE.put('anomalies:latest',
      JSON.stringify(list.slice(0, 100)));
  } catch (e) { /* Protokoll darf nie den Spielweg brechen */ }
}
function validCommon(r, nowMs) {
  if (!r || typeof r !== 'object') return 'bad-body';
  if (!ID_RE.test(String(r.playerId || ''))) return 'bad-player';
  if (r.oppId && !ID_RE.test(String(r.oppId))) return 'bad-opp';
  if (!r.gameId || String(r.gameId).length > 80) return 'bad-game';
  if ([5, 10, 15, 0].indexOf(Number(r.winScore)) < 0)
    return 'bad-winscore';
  const ts = Number(r.ts) || 0;
  if (!ts || ts < nowMs - MAX_AGE_MS || ts > nowMs + FUTURE_MS)
    return 'bad-ts';
  return '';
}
function validResult(r, nowMs) {
  const bad = validCommon(r, nowMs);
  if (bad) return bad;
  if (MODES.indexOf(r.mode) < 0) return 'bad-mode';
  if (r.mode === 'computer' && LEVELS.indexOf(r.level) < 0)
    return 'bad-level';
  const my = Number(r.myScore), opp = Number(r.oppScore);
  if (!Number.isInteger(my) || !Number.isInteger(opp) ||
      my < 0 || opp < 0 || my > 999 || opp > 999)
    return 'bad-score';
  if (r.winScore > 0) {
    const hi = Math.max(my, opp), lo = Math.min(my, opp);
    if (hi !== r.winScore || lo >= r.winScore)
      return 'score-not-final';
  } else if (r.mode !== 'endless') return 'bad-winscore';
  const dur = Number(r.durationSec) || 0;
  const points = my + opp;
  /* Plausibel: mind. ~2 s je Punkt (Aufschlag+Ballwechsel),
     höchstens 4 Stunden, Rally nicht absurd. Endlos ohne
     Punkte darf kurz sein. */
  if (dur < points * 2 || dur > 4 * 3600) return 'bad-duration';
  const rally = Number(r.maxRally) || 0;
  if (rally < 0 || rally > 1000) return 'bad-rally';
  if (r.nonce !== r.gameId + ':' + r.playerId) return 'bad-nonce';
  if (r.checksum !== checksum(canon(r))) return 'bad-checksum';
  return '';
}
async function updateBoard(env, r) {
  const aggKey = 'player:' + r.playerId + ':' + r.mode +
    (r.mode === 'computer' ? ':' + r.level : '');
  const raw = await env.PADDLE.get(aggKey);
  const a = raw ? JSON.parse(raw) : { playerId: r.playerId,
    name: r.name, mode: r.mode, level: r.level || '',
    wins: 0, losses: 0, points: 0, diff: 0, bestRally: 0,
    bestPoints: 0, games: 0 };
  a.name = String(r.name || a.name).slice(0, 24);
  a.games++;
  if (r.myScore > r.oppScore) a.wins++;
  else if (r.myScore < r.oppScore) a.losses++;
  a.points += r.myScore;
  a.diff += r.myScore - r.oppScore;
  a.bestRally = Math.max(a.bestRally, Number(r.maxRally) || 0);
  a.bestPoints = Math.max(a.bestPoints, r.myScore);
  await env.PADDLE.put(aggKey, JSON.stringify(a));
  const boardKey = 'board:' + r.mode;
  const braw = await env.PADDLE.get(boardKey);
  let board = braw ? JSON.parse(braw) : [];
  const rowKey = a.playerId + '|' + (a.level || '');
  board = board.filter(x => (x.playerId + '|' + (x.level || '')) !== rowKey);
  board.push(a);
  board.sort((x, y) => r.mode === 'endless'
    ? (y.bestPoints - x.bestPoints || y.bestRally - x.bestRally)
    : (y.wins - x.wins || y.diff - x.diff || y.points - x.points));
  board = board.slice(0, 50);
  await env.PADDLE.put(boardKey, JSON.stringify(board));
  boardCache.set(r.mode, { ts: Date.now(), board });
}
async function handleResult(req, env) {
  const nowMs = Date.now();
  let r;
  try { r = await req.json(); } catch (e) {
    return json({ error: 'bad-json' }, 422); }
  const bad = validResult(r, nowMs);
  if (bad) {
    await noteAnomaly(env, 'rejected', bad, r && r.gameId,
      r && r.playerId);
    return json({ error: bad }, 422);
  }
  if (!rateOk(r.playerId, nowMs))
    return json({ error: 'rate-limit' }, 429);
  const nonceKey = 'nonce:' + r.nonce;
  const seen = await env.PADDLE.get(nonceKey);
  if (seen) {
    const prev = JSON.parse(seen);
    if (prev.checksum === r.checksum)
      return json({ ok: true, duplicate: true });
    await noteAnomaly(env, 'replay', 'Nonce mit anderem ' +
      'Ergebnis wiederverwendet', r.gameId, r.playerId);
    return json({ conflict: true, anomaly: 'replay',
      detail: 'Dieses Spiel wurde schon mit anderem ' +
        'Ergebnis gemeldet – erster Stand bleibt.' }, 409);
  }
  /* Widerspruch zum anderen Handy? Match-Stand prüfen,
     bevor gezählt wird – nie still überschreiben. */
  if (r.mode === 'multi' && r.oppId) {
    const mraw = await env.PADDLE.get('match:' + r.gameId);
    if (mraw) {
      const m = JSON.parse(mraw);
      const other = m.reports && m.reports[r.oppId];
      if (other && other.endedAt &&
          (other.myScore !== r.oppScore ||
           other.oppScore !== r.myScore)) {
        await noteAnomaly(env, 'conflict',
          'Endstände widersprechen sich: ' + r.playerId +
          ' meldet ' + r.myScore + ':' + r.oppScore + ', ' +
          r.oppId + ' meldete ' + other.myScore + ':' +
          other.oppScore, r.gameId, r.playerId);
        return json({ conflict: true, anomaly: 'conflict',
          detail: 'Die Endstände der beiden Handys ' +
            'widersprechen sich – erster Stand bleibt, ' +
            'Widerspruch ist protokolliert.' }, 409);
      }
    }
  }
  await env.PADDLE.put(nonceKey,
    JSON.stringify({ checksum: r.checksum, ts: r.ts }),
    { expirationTtl: 60 * 24 * 3600 });
  await updateBoard(env, r);
  return json({ ok: true });
}
async function handleMatch(req, env) {
  const nowMs = Date.now();
  let m;
  try { m = await req.json(); } catch (e) {
    return json({ error: 'bad-json' }, 422); }
  const bad = validCommon(m, nowMs);
  if (bad) return json({ error: bad }, 422);
  const expect = checksum([m.gameId, m.playerId, m.oppId || '',
    m.winScore, m.myScore, m.oppScore, m.startedAt,
    m.endedAt, m.nonce].join('|'));
  if (m.nonce !== m.gameId + ':' + m.playerId + ':match' ||
      m.checksum !== expect)
    return json({ error: 'bad-checksum' }, 422);
  if (!rateOk(m.playerId, nowMs))
    return json({ error: 'rate-limit' }, 429);
  const key = 'match:' + m.gameId;
  const raw = await env.PADDLE.get(key);
  const rec = raw ? JSON.parse(raw)
    : { gameId: m.gameId, reports: {}, createdAt: nowMs };
  const mine = rec.reports[m.playerId];
  if (mine && mine.endedAt && m.endedAt &&
      mine.myScore === m.myScore && mine.oppScore === m.oppScore)
    return json({ ok: true, duplicate: true });
  if (mine && mine.endedAt && m.endedAt &&
      (mine.myScore !== m.myScore || mine.oppScore !== m.oppScore)) {
    await noteAnomaly(env, 'conflict',
      'Gleiches Handy meldet zwei Endstände für ein Spiel',
      m.gameId, m.playerId);
    return json({ conflict: true, anomaly: 'conflict',
      detail: 'Zwei verschiedene Endstände für dasselbe ' +
        'Spiel – erster Stand bleibt.' }, 409);
  }
  rec.reports[m.playerId] = { name: String(m.name || '').slice(0, 24),
    oppId: m.oppId || '', role: m.role, winScore: m.winScore,
    startedAt: m.startedAt, endedAt: m.endedAt,
    myScore: m.myScore, oppScore: m.oppScore,
    maxRally: m.maxRally, durationSec: m.durationSec,
    scoreHistory: Array.isArray(m.scoreHistory)
      ? m.scoreHistory.slice(0, 200) : [], ts: m.ts };
  const otherId = m.oppId;
  const other = otherId && rec.reports[otherId];
  let anomaly = '';
  if (other && other.endedAt && m.endedAt &&
      (other.myScore !== m.oppScore ||
       other.oppScore !== m.myScore)) {
    anomaly = 'conflict';
    rec.conflict = true;
    await noteAnomaly(env, 'conflict',
      'Endstände widersprechen sich: ' + m.playerId +
      ' meldet ' + m.myScore + ':' + m.oppScore + ', ' +
      otherId + ' meldete ' + other.myScore + ':' +
      other.oppScore, m.gameId, m.playerId);
  } else if (other && other.endedAt && m.endedAt) {
    rec.confirmed = true;
  }
  await env.PADDLE.put(key, JSON.stringify(rec),
    { expirationTtl: 90 * 24 * 3600 });
  return json({ ok: true, confirmed: !!rec.confirmed,
    anomaly: anomaly || undefined,
    detail: anomaly ? 'Die Endstände der beiden Handys ' +
      'widersprechen sich – Widerspruch protokolliert, ' +
      'erster Stand bleibt.' : undefined });
}
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS')
      return new Response(null, { headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type' } });
    if (url.pathname === '/health')
      return json({ ok: true, service: 'paddle-duell-server',
        version: '1.52' });
    if (url.pathname === '/result' && req.method === 'POST')
      return handleResult(req, env);
    if (url.pathname === '/match' && req.method === 'POST')
      return handleMatch(req, env);
    if (url.pathname === '/highscores') {
      const mode = url.searchParams.get('mode') || 'multi';
      if (MODES.indexOf(mode) < 0)
        return json({ error: 'bad-mode' }, 422);
      const c = boardCache.get(mode);
      if (c && Date.now() - c.ts < 20000)
        return json({ ok: true, mode, board: c.board });
      const raw = await env.PADDLE.get('board:' + mode);
      const board = raw ? JSON.parse(raw) : [];
      boardCache.set(mode, { ts: Date.now(), board });
      return json({ ok: true, mode, board });
    }
    if (url.pathname === '/anomalies') {
      const player = url.searchParams.get('player') || '';
      const raw = await env.PADDLE.get('anomalies:latest');
      const list = raw ? JSON.parse(raw) : [];
      return json({ ok: true, anomalies: player
        ? list.filter(a => a.playerId === player) : list });
    }
    return json({ error: 'not-found' }, 404);
  }
};
