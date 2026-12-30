// Ultimate Lightcycles Server-Schutz (Cloudflare Worker, kostenlos).
// Volkmer 30.12.2026: Highscores + Multiplayer auf Server, parallel
// dazu laeuft alles weiter ueber die Handys (MQTT, Host entscheidet).
// Der Server protokolliert/prueft nur: Rundenmeldungen von Host und
// Gaesten werden verglichen, Widersprueche als Auffaelligkeit
// protokolliert (nichts wird still ueberschrieben). Echtzeit-
// Steuerung bleibt Handy-zu-Handy, NICHT ueber den Server.
// Ehrlich: Client bleibt manipulierbar, Pruefsumme ist kein
// Geheimnis (steht in der App, keine Keys/Secrets). Sie stoppt nur
// bequemes Faelschen. KV sparsam: Spieler-Stand + Runde (TTL 30 T)
// + Session (TTL 7 T), Auffaelligkeiten nur bei echtem Widerspruch.
const SALT = ['lc', 'srv', '2026', 'par', 'allel'].join('-');
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
export function signRound(r) {
  return checksum([r.player, r.name, r.roundId, r.sessionId, r.role,
    r.humans, r.points, r.won ? 1 : 0, r.ts].join('|'));
}
export function signEvent(r) {
  return checksum([r.player, r.sessionId, r.type, r.roundNo || 0,
    r.ts].join('|'));
}
const PLAYER_RE = /^[A-Za-z0-9-]{4,40}$/;
const ID_RE = /^[A-Za-z0-9-]{4,80}$/;
function cleanName(n) {
  return String(n || 'Spieler').replace(/[<>&"']/g, '')
    .trim().slice(0, 24) || 'Spieler';
}
function nameKey(n) { return cleanName(n).toLowerCase(); }
export function validateRound(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Objekt';
  if (!PLAYER_RE.test(String(r.player || ''))) return 'Spieler ungültig';
  if (!ID_RE.test(String(r.roundId || ''))) return 'Runden-ID ungültig';
  if (!ID_RE.test(String(r.sessionId || ''))) return 'Session ungültig';
  if (r.role !== 'host' && r.role !== 'guest') return 'Rolle ungültig';
  if (!Number.isInteger(r.humans) || r.humans < 2 || r.humans > 4)
    return 'Menschenzahl unplausibel';
  // Max. 4 Motorraeder: pro Runde hoechstens 3 Punkte fuer einen.
  if (!Number.isInteger(r.points) || r.points < 0 || r.points > 3)
    return 'Punkte unplausibel';
  if (typeof r.won !== 'boolean') return 'Sieg ungültig';
  if (r.won && r.points < 1) return 'Sieg ohne Punkt unplausibel';
  if (r.durSec !== undefined &&
      (!Number.isFinite(r.durSec) || r.durSec < 2 || r.durSec > 3600))
    return 'Rundendauer unplausibel';
  if (!Number.isInteger(r.ts) || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (r.sig !== signRound(r)) return 'Prüfsumme falsch';
  return '';
}
export function validateEvent(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Objekt';
  if (!PLAYER_RE.test(String(r.player || ''))) return 'Spieler ungültig';
  if (!ID_RE.test(String(r.sessionId || ''))) return 'Session ungültig';
  if (!['lobby', 'start', 'round-end'].includes(r.type))
    return 'Ereignis ungültig';
  if (!Number.isInteger(r.ts) || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (r.sig !== signEvent(r)) return 'Prüfsumme falsch';
  return '';
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS'}});
}
const rateBuckets = new Map();
export function _resetRateLimits() { rateBuckets.clear(); }
function rateLimited(player, limit, windowMs) {
  const nowMs = Date.now();
  const key = player + ':' + Math.floor(nowMs / windowMs);
  const n = (rateBuckets.get(key) || 0) + 1;
  rateBuckets.set(key, n);
  if (rateBuckets.size > 5000) {
    for (const k of rateBuckets.keys())
      if (!k.endsWith(':' + Math.floor(nowMs / windowMs)))
        rateBuckets.delete(k);
  }
  return n > limit;
}
let rankingCache = null;
async function readJson(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}
async function logAnomaly(kv, entry) {
  const raw = await kv.get('anomalies:latest');
  const list = raw ? JSON.parse(raw) : [];
  list.unshift(entry);
  await kv.put('anomalies:latest', JSON.stringify(list.slice(0, 100)));
}
export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return json({ok: true});
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ok: true, service: 'lightcycles-schutz',
      version: '1.77'});
  const kv = env.RANKING;
  if (!kv) return json({ok: false, error: 'KV fehlt'}, 500);
  if (url.pathname === '/ranking' && request.method === 'GET') {
    if (rankingCache && Date.now() - rankingCache.at < 20000)
      return json(rankingCache.body);
    const list = await kv.list({prefix: 'player:'});
    const byName = {};
    for (const k of list.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const p = JSON.parse(raw);
      const cur = byName[nameKey(p.name)] ||
        (byName[nameKey(p.name)] = {name: p.name, points: 0,
          wins: 0, rounds: 0, games: 0, updated: 0});
      cur.points += p.points; cur.wins += p.wins;
      cur.rounds += p.rounds; cur.games += p.games;
      if (p.updated >= cur.updated) { cur.updated = p.updated; cur.name = p.name; }
    }
    const entries = Object.values(byName)
      .filter(e => e.rounds > 0 || e.points > 0)
      .sort((a, b) => b.points - a.points || b.wins - a.wins ||
        a.updated - b.updated);
    const body = {ok: true, serverChecked: true,
      entriesCount: entries.length, entries: entries.slice(0, 100)};
    rankingCache = {at: Date.now(), body};
    return json(body);
  }
  if (url.pathname === '/anomalies' && request.method === 'GET') {
    const raw = await kv.get('anomalies:latest');
    const list = raw ? JSON.parse(raw) : [];
    // Keine Spieler-IDs herausgeben, nur Name/Typ/Zeit/Detail.
    return json({ok: true, entries: list.map(a => ({
      type: a.type, name: a.name, detail: a.detail, ts: a.ts}))});
  }
  if (url.pathname === '/event' && request.method === 'POST') {
    const r = await readJson(request, 4096);
    if (!r) return json({ok: false, error: 'kein JSON'}, 400);
    const problem = validateEvent(r, Date.now());
    if (problem) return json({ok: false, error: problem}, 400);
    if (rateLimited(r.player, 240, 3600000))
      return json({ok: false, error: 'zu viele Ereignisse'}, 429);
    const key = 'session:' + r.sessionId;
    const raw = await kv.get(key);
    const s = raw ? JSON.parse(raw) : {events: [], players: []};
    const dup = s.events.some(e => e.player === r.player &&
      e.type === r.type && (e.roundNo || 0) === (r.roundNo || 0));
    if (dup) return json({ok: true, duplicate: true});
    if (r.type === 'round-end' &&
        !s.events.some(e => e.type === 'start')) {
      await logAnomaly(kv, {type: 'rundenende-ohne-start',
        name: cleanName(r.name), player: r.player,
        detail: 'Session ' + r.sessionId, ts: Date.now()});
    }
    s.events.push({player: r.player, type: r.type,
      roundNo: r.roundNo || 0, ts: r.ts});
    s.events = s.events.slice(-50);
    if (!s.players.includes(r.player)) s.players.push(r.player);
    await kv.put(key, JSON.stringify(s), {expirationTtl: 7 * 86400});
    return json({ok: true, counted: true});
  }
  if (url.pathname === '/round' && request.method === 'POST') {
    const r = await readJson(request, 4096);
    if (!r) return json({ok: false, error: 'kein JSON'}, 400);
    const problem = validateRound(r, Date.now());
    if (problem) return json({ok: false, error: problem}, 400);
    if (rateLimited(r.player, 180, 3600000))
      return json({ok: false, error: 'zu viele Runden'}, 429);
    const name = cleanName(r.name);
    const rKey = 'round:' + r.roundId;
    const rawRound = await kv.get(rKey);
    const round = rawRound ? JSON.parse(rawRound)
      : {sessionId: r.sessionId, reports: {}};
    const prev = round.reports[r.player];
    if (prev) {
      if (prev.points === r.points && prev.won === r.won)
        return json({ok: true, duplicate: true}); // idempotent
      await logAnomaly(kv, {type: 'widerspruch-spieler', name,
        player: r.player,
        detail: 'Runde ' + r.roundId + ': erst ' + prev.points +
          ' Punkte/Sieg=' + prev.won + ', dann ' + r.points +
          '/Sieg=' + r.won + ' – erster Stand bleibt',
        ts: Date.now()});
      return json({ok: true, duplicate: true, anomaly: true});
    }
    // Host-/Gast-Vergleich gegen bisherige Meldungen der Runde.
    const others = Object.entries(round.reports);
    const anomalies = [];
    if (others.some(([, o]) => o.humans !== r.humans))
      anomalies.push('menschenzahl-widerspruch');
    if (r.won && others.some(([, o]) => o.won))
      anomalies.push('zwei-sieger');
    const totalPoints = r.points +
      others.reduce((sum, [, o]) => sum + o.points, 0);
    // 4 Motorraeder: max. 3+2+1=6 Punkte in einer Runde gesamt.
    if (totalPoints > 6) anomalies.push('punkte-summe-zu-hoch');
    round.reports[r.player] = {name, role: r.role, humans: r.humans,
      points: r.points, won: r.won, ts: r.ts};
    await kv.put(rKey, JSON.stringify(round),
      {expirationTtl: 30 * 86400});
    for (const type of anomalies)
      await logAnomaly(kv, {type, name, player: r.player,
        detail: 'Runde ' + r.roundId, ts: Date.now()});
    // Spieler-Stand nur einmal je Runde erhoehen.
    const pKey = 'player:' + r.player + '|' + nameKey(name);
    const rawP = await kv.get(pKey);
    const p = rawP ? JSON.parse(rawP)
      : {name, points: 0, wins: 0, rounds: 0, games: 0, sessions: []};
    p.name = name;
    p.points += r.points;
    if (r.won) p.wins++;
    p.rounds++;
    if (!p.sessions.includes(r.sessionId)) {
      p.sessions.push(r.sessionId);
      p.sessions = p.sessions.slice(-100);
      p.games++;
    }
    p.updated = Date.now();
    await kv.put(pKey, JSON.stringify(p));
    rankingCache = null;
    return json({ok: true, counted: true,
      anomaly: anomalies.length > 0, points: p.points,
      wins: p.wins, rounds: p.rounds});
  }
  return json({ok: false, error: 'nicht gefunden'}, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
