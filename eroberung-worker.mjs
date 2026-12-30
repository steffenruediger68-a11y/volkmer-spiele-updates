// Eroberung Server-Schutz (Volkmer 30.12.2026):
// Highscores auf Server + Multiplayer auf Server,
// parallel zum Handy/MQTT („parallel dazu soll es auch
// über die Handys laufen. Falls etwas auffällt“).
//
// Kostenloser Cloudflare Worker + KV, keine Keys im
// Client, kein Logging von Payload/ID.
//   GET  /health       -> {ok,service,kv}
//   GET  /ranking      -> servergeprüfte Bestenliste
//   POST /highscore    Partie-Ergebnis, plausibilisiert,
//                      Punkte serverseitig neu gerechnet,
//                      jede Partie-ID nur einmal gezählt
//                      (Replay/Duplikat -> counted:false)
//   POST /mirror       Host spiegelt Online-Partie
//                      (Zug-Nummer + Prüfsumme); Replay/
//                      Widerspruch -> 409 + Protokoll,
//                      Lücke (verlorener Zug) -> gilt,
//                      aber protokolliert
//   POST /mirror-check Gast vergleicht seinen Handy-
//                      Stand mit dem Spiegel (nur Lesen)
//   GET  /anomalies    Auffälligkeiten (Typ/Zeit, keine
//                      Namen/IDs in der Ausgabe)
// KV sparen: nur hs:<id>, game:<id> (TTL 90 Tage),
// mirror:<room> (TTL 7 Tage), anomaly:* (TTL 30 Tage,
// gedeckelt). Client spiegelt höchstens alle 5 s.
const SERVICE = 'eroberung-schutz';
const MODES = ['classic', 'missions', 'quick'];
const ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const GAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{5,63}$/;
const HASH_RE = /^[0-9a-f]{8}$/;
const MAX_BODY = 4096;
const RATE = { POST: 60, GET: 240 };
const rateBuckets = new Map();
function rateLimited(method, ip, nowMs) {
  const limit = RATE[method];
  if (!limit || !ip) return false;
  const key = method + ':' + ip;
  let b = rateBuckets.get(key);
  if (!b || nowMs - b.start >= 60000) {
    b = { start: nowMs, n: 0 }; rateBuckets.set(key, b);
  }
  b.n++;
  if (rateBuckets.size > 10000)
    for (const [k, v] of rateBuckets)
      if (nowMs - v.start >= 60000) rateBuckets.delete(k);
  return b.n > limit;
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-max-age': '86400',
    },
  });
}
const bad = (error, status) => json({ ok: false, error }, status || 400);
const normId = v => {
  const s = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? s.slice(0, 4) + '-' + s.slice(4) : '';
};
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const quickTarget = p => (p === 2 ? 29 : p === 3 ? 22 : 20);
function pointsFor(r) {
  return Math.max(0, (r.won ? 1000 : 0) + r.territories * 10 +
    r.armies * 2 - (r.won ? r.rounds * 5 : 0));
}
function validateResult(r, nowMs) {
  if (!r || typeof r !== 'object') return { ok: false, error: 'body' };
  const player = normId(r.player);
  if (!ID_RE.test(player)) return { ok: false, error: 'player' };
  if (!GAME_RE.test(String(r.gameId || '')))
    return { ok: false, error: 'gameId' };
  if (!MODES.includes(r.mode)) return { ok: false, error: 'mode' };
  if (!intIn(r.players, 2, 6)) return { ok: false, error: 'players' };
  if (!intIn(r.rounds, 1, 500)) return { ok: false, error: 'rounds' };
  if (!intIn(r.territories, 0, 42))
    return { ok: false, error: 'territories' };
  if (!intIn(r.armies, 0, 2000)) return { ok: false, error: 'armies' };
  if (typeof r.won !== 'boolean') return { ok: false, error: 'won' };
  if (typeof r.online !== 'boolean') return { ok: false, error: 'online' };
  if (r.territories === 0 && r.armies !== 0)
    return { ok: false, error: 'armies-territories' };
  if (r.territories > 0 && r.armies < r.territories)
    return { ok: false, error: 'armies-territories' };
  if (r.won && r.mode === 'classic' && r.territories !== 42)
    return { ok: false, error: 'won-classic' };
  if (r.won && r.mode === 'quick' &&
      r.territories < quickTarget(r.players))
    return { ok: false, error: 'won-quick' };
  if (r.won && r.mode === 'missions' && r.territories < 1)
    return { ok: false, error: 'won-missions' };
  if (!r.won && r.territories === 42)
    return { ok: false, error: 'lost-42' };
  const ts = +r.ts || 0, now = nowMs || Date.now();
  if (!ts || ts > now + 86400000 || ts < now - 90 * 86400000)
    return { ok: false, error: 'ts' };
  const points = pointsFor(r);
  if (r.points != null && r.points !== points)
    return { ok: false, error: 'points' };
  return { ok: true, points, player };
}
function validateMirror(m, nowMs) {
  if (!m || typeof m !== 'object') return { ok: false, error: 'body' };
  if (!GAME_RE.test(String(m.roomId || '')))
    return { ok: false, error: 'roomId' };
  if (!ID_RE.test(normId(m.hostId))) return { ok: false, error: 'hostId' };
  if (!intIn(m.seq, 1, 100000)) return { ok: false, error: 'seq' };
  if (!HASH_RE.test(String(m.hash || ''))) return { ok: false, error: 'hash' };
  if (!intIn(m.round, 1, 500)) return { ok: false, error: 'round' };
  const ts = +m.ts || 0, now = nowMs || Date.now();
  if (!ts || ts > now + 86400000 || ts < now - 7 * 86400000)
    return { ok: false, error: 'ts' };
  return { ok: true };
}
function compareMirror(stored, m) {
  if (!stored) return { type: 'new', accept: true };
  if (m.seq === stored.seq && m.hash === stored.hash)
    return { type: 'duplicate', accept: false, counted: true };
  if (m.seq <= stored.seq)
    return { type: 'replay', accept: false, anomaly: true };
  if (m.seq > stored.seq + 1)
    return { type: 'gap', accept: true, anomaly: true,
      missing: m.seq - stored.seq - 1 };
  return { type: 'ok', accept: true };
}
async function logAnomaly(env, type, detail) {
  try {
    const key = 'anomaly:' + Date.now() + '-' +
      Math.random().toString(36).slice(2, 8);
    await env.RANKING.put(key, JSON.stringify(
      { type, detail: String(detail || '').slice(0, 120),
        ts: Date.now() }),
      { expirationTtl: 30 * 86400 });
  } catch (e) { /* Protokoll darf nie das Spiel blockieren */ }
}
async function readBody(req) {
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    if (req.method === 'OPTIONS') return json({ ok: true });
    const ip = req.headers.get('cf-connecting-ip') || '';
    if (rateLimited(req.method, ip, Date.now()))
      return bad('rate', 429);
    if (!env.RANKING) return bad('kv-missing', 503);

    if (req.method === 'GET' && path === '/health')
      return json({ ok: true, service: SERVICE, kv: true });

    if (req.method === 'GET' && path === '/ranking') {
      const list = await env.RANKING.list({ prefix: 'hs:', limit: 200 });
      const entries = [];
      for (const k of list.keys) {
        const v = await env.RANKING.get(k.name, 'json');
        if (v) entries.push(v);
      }
      entries.sort((a, b) => b.points - a.points || b.wins - a.wins);
      return json({ ok: true, serverChecked: true,
        entries: entries.slice(0, 50) });
    }

    if (req.method === 'GET' && path === '/anomalies') {
      const list = await env.RANKING.list(
        { prefix: 'anomaly:', limit: 100 });
      const out = [];
      for (const k of list.keys.slice(-50)) {
        const v = await env.RANKING.get(k.name, 'json');
        if (v) out.push({ type: v.type, ts: v.ts });
      }
      out.sort((a, b) => b.ts - a.ts);
      return json({ ok: true, anomalies: out });
    }

    if (req.method === 'POST' && path === '/highscore') {
      const r = await readBody(req);
      const v = validateResult(r, Date.now());
      if (!v.ok) {
        await logAnomaly(env, 'highscore-invalid', v.error);
        return bad(v.error, 422);
      }
      const gameKey = 'game:' + r.gameId + ':' + v.player;
      const seen = await env.RANKING.get(gameKey);
      if (seen) // Replay/Duplikat: schon gezählt, kein Verlust
        return json({ ok: true, counted: false, duplicate: true,
          points: v.points });
      const hsKey = 'hs:' + v.player;
      const cur = (await env.RANKING.get(hsKey, 'json')) || {
        player: v.player, name: '', points: 0, wins: 0, games: 0,
        bestTerritories: 0, updatedAt: 0 };
      cur.name = String(r.name || cur.name || '').slice(0, 24);
      cur.points += v.points;
      cur.games += 1;
      if (r.won) cur.wins += 1;
      cur.bestTerritories = Math.max(cur.bestTerritories || 0,
        r.territories);
      cur.updatedAt = Date.now();
      await env.RANKING.put(hsKey, JSON.stringify(cur));
      await env.RANKING.put(gameKey, '1',
        { expirationTtl: 90 * 86400 });
      return json({ ok: true, counted: true, points: v.points,
        total: cur.points, wins: cur.wins, games: cur.games });
    }

    if (req.method === 'POST' && path === '/mirror') {
      const m = await readBody(req);
      const v = validateMirror(m, Date.now());
      if (!v.ok) {
        await logAnomaly(env, 'mirror-invalid', v.error);
        return bad(v.error, 422);
      }
      const key = 'mirror:' + m.roomId;
      const stored = await env.RANKING.get(key, 'json');
      // Doppelte Partie: anderer Host für denselben Raum
      if (stored && normId(stored.hostId) !== normId(m.hostId)) {
        await logAnomaly(env, 'mirror-host-conflict', m.roomId);
        return json({ ok: false, error: 'host-conflict',
          anomaly: true }, 409);
      }
      const c = compareMirror(stored, m);
      if (c.anomaly)
        await logAnomaly(env, 'mirror-' + c.type,
          m.roomId + ' seq ' + m.seq +
          (c.missing ? ' missing ' + c.missing : ''));
      if (!c.accept)
        return json({ ok: c.type === 'duplicate',
          counted: !!c.counted, duplicate: c.type === 'duplicate',
          anomaly: !!c.anomaly, type: c.type,
          storedSeq: stored ? stored.seq : 0 },
          c.type === 'duplicate' ? 200 : 409);
      await env.RANKING.put(key, JSON.stringify({
        roomId: m.roomId, hostId: normId(m.hostId), seq: m.seq,
        hash: m.hash, round: m.round,
        phase: String(m.phase || '').slice(0, 24), ts: m.ts }),
        { expirationTtl: 7 * 86400 });
      return json({ ok: true, type: c.type, seq: m.seq,
        anomaly: !!c.anomaly, missing: c.missing || 0 });
    }

    if (req.method === 'POST' && path === '/mirror-check') {
      const m = await readBody(req);
      const v = validateMirror(m, Date.now());
      if (!v.ok) return bad(v.error, 422);
      const stored = await env.RANKING.get(
        'mirror:' + m.roomId, 'json');
      if (!stored)
        return json({ ok: true, type: 'unknown', match: false });
      const match = stored.seq === m.seq && stored.hash === m.hash;
      if (!match && m.seq === stored.seq) {
        await logAnomaly(env, 'mirror-mismatch', m.roomId);
        return json({ ok: true, type: 'mismatch', match: false,
          anomaly: true, storedSeq: stored.seq });
      }
      return json({ ok: true, type: match ? 'match' : 'behind',
        match, storedSeq: stored.seq });
    }

    return bad('not-found', 404);
  },
};
export { validateResult, validateMirror, compareMirror, pointsFor };
