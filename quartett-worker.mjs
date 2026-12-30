// Quartetto Server-Schutz (5.53, Cloudflare Worker, kostenlos).
// Volkmer: „Highscores auf Server und Multiplayer auf Server.
// Ja. Aber parallel dazu soll es auch über die Handys laufen.
// Falls etwas auffällt“
//
// Ehrlich: Der Client bleibt manipulierbar, die Prüfsumme ist
// kein Geheimnis (sie steht in der App) – sie stoppt nur
// bequemes Fälschen lokaler Werte. Der Server rechnet die
// Highscore-Summe aus der Aufschlüsselung selbst, lehnt
// unmögliche Werte ab und protokolliert Auffälligkeiten,
// statt still zu überschreiben. Das Spiel selbst läuft
// parallel weiter über die Handys (MQTT/WLAN/Bluetooth/
// Async); der Server ist Abgleich + Gedächtnis, nie die
// einzige Wahrheit. Bei Server-Ausfall spielt die App wie
// bisher weiter (Handy-Fallback).
//
// KV sparen (Free Tier): genau ein Key „ranking“ (alle
// Spieler + Nonces + Auffälligkeiten kompakt) plus ein Key
// je laufender Partie „game:<id>“ mit Ablauf (90 Tage),
// Ereignisse kompakt auf die letzten 30 gekürzt.
const DECKS = ['auto', 'schiffe', 'panzer', 'konsolen',
  'kriegsschiffe', 'hochhaeuser', 'schauspieler', 'diktatoren',
  'synthesizer', 'grooveboxen', 'uboote', 'bands', 'hunde',
  'dinosaurier'];
const EVENT_KINDS = ['start', 'choose', 'result', 'tie',
  'continue', 'abort', 'end', 'async'];
// Verschleierter App-Schlüssel (kein echtes Geheimnis).
const SALT = ['qt', 'srv', '2026', 'par', 'allel'].join('-');
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
export function snapshotCanonical(s) {
  const rows = (s.rows || []).map(r =>
    [r.deck, r.opp, r.mine, r.theirs, r.safe || 0,
     r.wins || 0, r.losses || 0].join(':')).sort().join(';');
  const results = (s.results || []).map(r =>
    [r.gameId, r.deck, r.opp, r.won ? 1 : 0,
     r.mine, r.theirs].join(':')).sort().join(';');
  return ['snapshot', s.playerId, s.nonce, s.ts, s.total,
    s.wins, s.losses, rows, results].join('|');
}
export function eventCanonical(e) {
  return ['event', e.gameId, e.seq, e.kind, e.playerId,
    e.deck || '', e.opp || '', e.category || '',
    e.myCount == null ? '' : e.myCount,
    e.oppCount == null ? '' : e.oppCount,
    e.safeCount == null ? '' : e.safeCount,
    e.stateHash || '', e.nonce, e.ts].join('|');
}
function cleanName(raw) {
  return String(raw == null ? '' : raw)
    .replace(/[<>&"']/g, '').trim().slice(0, 24) || 'Spieler';
}
function validPlayerId(id) {
  return /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(String(id || ''));
}
function intIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
// Snapshot prüfen + Summe selbst rechnen.
// Rückgabe {ok, error} oder {ok:true,total,perDeck,wins,losses}
export function validateSnapshot(s, nowMs) {
  if (!s || typeof s !== 'object') return { ok: false, error: 'body' };
  if (s.guest || s.incognito)
    return { ok: false, error: 'guest-incognito' };
  if (!validPlayerId(s.playerId))
    return { ok: false, error: 'playerId' };
  if (!s.nonce || String(s.nonce).length < 8 ||
      String(s.nonce).length > 64)
    return { ok: false, error: 'nonce' };
  const ts = Number(s.ts) || 0;
  if (!ts || Math.abs(nowMs - ts) > 7 * 86400000)
    return { ok: false, error: 'ts' };
  if (!Array.isArray(s.rows) || s.rows.length > 200)
    return { ok: false, error: 'rows' };
  if (!Array.isArray(s.results || []) ||
      (s.results || []).length > 20)
    return { ok: false, error: 'results' };
  const perDeck = {}; DECKS.forEach(d => { perDeck[d] = 0; });
  let total = 0, wins = 0, losses = 0;
  const seenRow = new Set();
  for (const r of s.rows) {
    if (!r || DECKS.indexOf(r.deck) < 0)
      return { ok: false, error: 'deck' };
    if (!validPlayerId(r.opp) || r.opp === s.playerId)
      return { ok: false, error: 'opp' };
    // Pro Quartett/Gegner: 0..31 eigene, Summe + verwahrter
    // Safe genau 32 (Safe zählt für niemanden).
    if (!intIn(r.mine, 0, 31) || !intIn(r.theirs, 0, 31) ||
        !intIn(r.safe || 0, 0, 30))
      return { ok: false, error: 'counts' };
    if (r.mine + r.theirs + (r.safe || 0) !== 32)
      return { ok: false, error: 'sum32' };
    if (!intIn(r.wins || 0, 0, 100000) ||
        !intIn(r.losses || 0, 0, 100000))
      return { ok: false, error: 'wins' };
    const key = r.deck + '|' + r.opp;
    if (seenRow.has(key)) return { ok: false, error: 'dup-row' };
    seenRow.add(key);
    perDeck[r.deck] += r.mine;
    total += r.mine;
    wins += r.wins || 0;
    losses += r.losses || 0;
  }
  const seenGame = new Set();
  for (const r of (s.results || [])) {
    if (!r || !r.gameId || String(r.gameId).length > 80 ||
        DECKS.indexOf(r.deck) < 0 || !validPlayerId(r.opp))
      return { ok: false, error: 'result' };
    // Beendete echte Partie endet 31/1.
    if (!((r.mine === 31 && r.theirs === 1) ||
          (r.mine === 1 && r.theirs === 31)))
      return { ok: false, error: 'result-counts' };
    if (!!r.won !== (r.mine === 31))
      return { ok: false, error: 'result-won' };
    if (seenGame.has(r.gameId))
      return { ok: false, error: 'dup-game' };
    seenGame.add(r.gameId);
  }
  // Gefälschte Summen fliegen raus: Server rechnet selbst.
  if (s.total !== total || s.wins !== wins ||
      s.losses !== losses)
    return { ok: false, error: 'forged-total' };
  if (s.checksum !== checksum(snapshotCanonical(s)))
    return { ok: false, error: 'checksum' };
  return { ok: true, total, perDeck, wins, losses };
}
export function validateEvent(e, nowMs) {
  if (!e || typeof e !== 'object') return { ok: false, error: 'body' };
  if (e.guest || e.incognito)
    return { ok: false, error: 'guest-incognito' };
  if (!e.gameId || String(e.gameId).length > 80 ||
      !/^[A-Za-z0-9._-]+$/.test(String(e.gameId)))
    return { ok: false, error: 'gameId' };
  if (!validPlayerId(e.playerId))
    return { ok: false, error: 'playerId' };
  if (e.opp && !validPlayerId(e.opp))
    return { ok: false, error: 'opp' };
  if (EVENT_KINDS.indexOf(e.kind) < 0)
    return { ok: false, error: 'kind' };
  if (!intIn(e.seq, 0, 100000))
    return { ok: false, error: 'seq' };
  if (e.deck && DECKS.indexOf(e.deck) < 0)
    return { ok: false, error: 'deck' };
  for (const f of ['myCount', 'oppCount', 'safeCount']) {
    if (e[f] != null && !intIn(e[f], 0, 32))
      return { ok: false, error: 'counts' };
  }
  if (e.myCount != null && e.oppCount != null &&
      e.safeCount != null &&
      e.myCount + e.oppCount + e.safeCount !== 32)
    return { ok: false, error: 'sum32' };
  if (e.kind === 'end' && e.myCount != null &&
      !((e.myCount === 31 && e.oppCount === 1) ||
        (e.myCount === 1 && e.oppCount === 31)))
    return { ok: false, error: 'end-counts' };
  if (!e.nonce || String(e.nonce).length < 8 ||
      String(e.nonce).length > 64)
    return { ok: false, error: 'nonce' };
  const ts = Number(e.ts) || 0;
  if (!ts || Math.abs(nowMs - ts) > 7 * 86400000)
    return { ok: false, error: 'ts' };
  if (e.checksum !== checksum(eventCanonical(e)))
    return { ok: false, error: 'checksum' };
  return { ok: true };
}
// Rate-Limit pro Spieler/IP, im Speicher des Workers
// (kostenlos, kein KV dafür verbrennen).
const rateBuckets = new Map();
export function rateLimited(key, nowMs, limit, windowMs) {
  const b = rateBuckets.get(key) || [];
  const fresh = b.filter(t => nowMs - t < windowMs);
  if (fresh.length >= limit) {
    rateBuckets.set(key, fresh);
    return true;
  }
  fresh.push(nowMs);
  rateBuckets.set(key, fresh);
  if (rateBuckets.size > 5000) rateBuckets.clear();
  return false;
}
export function _resetRateLimits() { rateBuckets.clear(); }

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type' }
  });
}
async function readJson(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}
async function loadRanking(env) {
  try {
    const raw = env.RANKING
      ? await env.RANKING.get('ranking') : null;
    const data = raw ? JSON.parse(raw) : null;
    if (data && data.players) return data;
  } catch (e) {}
  return { players: {}, anomalies: [] };
}
async function saveRanking(env, data) {
  if (!env.RANKING) return;
  data.anomalies = (data.anomalies || []).slice(-100);
  await env.RANKING.put('ranking', JSON.stringify(data));
}
function noteAnomaly(data, kind, detail, nowMs) {
  data.anomalies = data.anomalies || [];
  data.anomalies.push({ kind, detail: String(detail).slice(0, 200),
    ts: nowMs });
  data.anomalies = data.anomalies.slice(-100);
}
export function publicRanking(data) {
  const entries = Object.keys(data.players || {}).map(id => {
    const p = data.players[id];
    return { playerId: id, name: p.name, total: p.total,
      perDeck: p.perDeck, wins: p.wins, losses: p.losses,
      appVersion: p.appVersion || '', updated: p.updated,
      serverChecked: true };
  }).sort((a, b) => b.total - a.total ||
    b.wins - a.wins || a.updated - b.updated);
  return entries.slice(0, 200);
}

export async function handle(request, env) {
  const url = new URL(request.url);
  const nowMs = Date.now();
  if (request.method === 'OPTIONS') return json({ ok: true });
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ ok: true, service: 'quartett-schutz',
      version: '5.53', kv: !!env.RANKING });
  if (url.pathname === '/ranking' && request.method === 'GET') {
    const data = await loadRanking(env);
    return json({ ok: true, serverChecked: true,
      entries: publicRanking(data),
      anomalies: (data.anomalies || []).length });
  }
  if (url.pathname === '/snapshot' && request.method === 'POST') {
    const s = await readJson(request, 65536);
    if (!s) return json({ ok: false, error: 'body' }, 400);
    if (rateLimited('snap:' + (s.playerId || '?'), nowMs, 12, 600000))
      return json({ ok: false, error: 'rate-limit' }, 429);
    const v = validateSnapshot(s, nowMs);
    if (!v.ok) return json({ ok: false, error: v.error }, 400);
    const data = await loadRanking(env);
    const old = data.players[s.playerId] || null;
    // Replay-Schutz: gleiche Nonce zählt nie zweimal.
    if (old && (old.nonces || []).indexOf(s.nonce) >= 0)
      return json({ ok: false, error: 'replay' }, 409);
    // Gegnerpaar-Abgleich: Kennt der Server den Gegner im
    // selben Quartett, muss mine + Gegner-mine + Safe = 32
    // sein. Widerspruch (z. B. einer noch alter Stand):
    // nichts still überschreiben, alten Stand behalten,
    // Auffälligkeit protokollieren, ehrlich 202 melden.
    for (const r of s.rows) {
      const opp = data.players[r.opp];
      if (!opp || !opp.rows) continue;
      const orow = opp.rows.find(x =>
        x.deck === r.deck && x.opp === s.playerId);
      if (!orow) continue;
      if (r.mine + orow.mine + (r.safe || 0) !== 32 ||
          (r.safe || 0) !== (orow.safe || 0)) {
        noteAnomaly(data, 'pair-mismatch',
          s.playerId + ' vs ' + r.opp + ' ' + r.deck +
          ' mine=' + r.mine + ' oppMine=' + orow.mine +
          ' safe=' + (r.safe || 0) + '/' + (orow.safe || 0),
          nowMs);
        await saveRanking(env, data);
        return json({ ok: false, held: true,
          error: 'pair-mismatch',
          note: 'Alter Stand bleibt, Auffälligkeit notiert.' },
          202);
      }
    }
    // Wachstums-Cap ohne ehrliche Spieler zu bestrafen:
    // Riesensprung ohne neue beendete Spiele wird gehalten
    // + protokolliert, nicht still übernommen.
    const knownGames = new Set(old ? (old.games || []) : []);
    const newGames = (s.results || [])
      .filter(r => !knownGames.has(r.gameId));
    if (old && v.total - old.total > 62 + 31 * newGames.length) {
      noteAnomaly(data, 'growth',
        s.playerId + ' ' + old.total + '->' + v.total +
        ' neueSpiele=' + newGames.length, nowMs);
      await saveRanking(env, data);
      return json({ ok: false, held: true, error: 'growth',
        note: 'Alter Stand bleibt, Auffälligkeit notiert.' },
        202);
    }
    // Doppelte Spiel-IDs in Ergebnissen zählen nicht doppelt:
    // Siege/Niederlagen kommen aus den Zeilen, Spieleliste
    // wird nur als Gedächtnis kompakt gehalten.
    const games = Array.from(new Set(
      (old ? (old.games || []) : [])
        .concat((s.results || []).map(r => r.gameId))))
      .slice(-50);
    data.players[s.playerId] = {
      name: cleanName(s.name), total: v.total,
      perDeck: v.perDeck, wins: v.wins, losses: v.losses,
      rows: s.rows.map(r => ({ deck: r.deck, opp: r.opp,
        mine: r.mine, theirs: r.theirs, safe: r.safe || 0 })),
      games,
      nonces: ((old && old.nonces) || []).concat([s.nonce])
        .slice(-50),
      appVersion: String(s.appVersion || '').slice(0, 20),
      updated: nowMs
    };
    await saveRanking(env, data);
    return json({ ok: true, serverChecked: true,
      total: v.total, newGames: newGames.length });
  }
  if (url.pathname === '/event' && request.method === 'POST') {
    const e = await readJson(request, 16384);
    if (!e) return json({ ok: false, error: 'body' }, 400);
    if (rateLimited('ev:' + (e.playerId || '?'), nowMs, 120, 600000))
      return json({ ok: false, error: 'rate-limit' }, 429);
    const v = validateEvent(e, nowMs);
    if (!v.ok) return json({ ok: false, error: v.error }, 400);
    const key = 'game:' + e.gameId;
    let game = null;
    try {
      const raw = env.RANKING ? await env.RANKING.get(key) : null;
      game = raw ? JSON.parse(raw) : null;
    } catch (err) {}
    if (!game) game = { gameId: e.gameId, deck: e.deck || '',
      players: [], lastSeq: -1, ended: false, events: [],
      anomalies: [], updated: nowMs };
    const eventId = [e.gameId, e.seq, e.kind, e.playerId]
      .join(':');
    // Replay / doppelt gesendet: zählt nicht doppelt.
    if (game.events.some(x => x.id === eventId))
      return json({ ok: true, duplicate: true,
        lastSeq: game.lastSeq });
    const anomalies = [];
    if (game.ended && e.kind !== 'end')
      anomalies.push('after-end');
    // Verlorene Züge: Lücke in der Zugnummer erkennen,
    // aber ehrlich weiterlaufen lassen (Handy bleibt
    // Wahrheit), nur protokollieren.
    if (e.kind !== 'start' && game.lastSeq >= 0 &&
        e.seq > game.lastSeq + 1)
      anomalies.push('seq-gap ' + game.lastSeq + '->' + e.seq);
    // Widerspruch: gleiche Zugnummer, anderer Zustand.
    const clash = game.events.find(x => x.seq === e.seq &&
      x.playerId !== e.playerId && e.stateHash &&
      x.stateHash && x.stateHash !== e.stateHash &&
      (x.kind === 'result' || x.kind === 'tie' ||
       x.kind === 'end') &&
      (e.kind === 'result' || e.kind === 'tie' ||
       e.kind === 'end'));
    if (clash) anomalies.push('state-conflict seq=' + e.seq);
    if (game.deck && e.deck && game.deck !== e.deck)
      anomalies.push('deck-conflict');
    // Doppelte Partie: zweiter Start mit anderen Spielern.
    if (e.kind === 'start' && game.events.some(
        x => x.kind === 'start') &&
        game.players.length &&
        game.players.indexOf(e.playerId) < 0 &&
        (!e.opp || game.players.indexOf(e.opp) < 0))
      anomalies.push('duplicate-game');
    if (game.players.indexOf(e.playerId) < 0)
      game.players.push(e.playerId);
    if (e.opp && game.players.indexOf(e.opp) < 0)
      game.players.push(e.opp);
    game.players = game.players.slice(0, 4);
    if (!game.deck && e.deck) game.deck = e.deck;
    game.events.push({ id: eventId, seq: e.seq, kind: e.kind,
      playerId: e.playerId, category: e.category || '',
      myCount: e.myCount, oppCount: e.oppCount,
      safeCount: e.safeCount, stateHash: e.stateHash || '',
      ts: e.ts });
    game.events = game.events.slice(-30);
    if (e.seq > game.lastSeq) game.lastSeq = e.seq;
    if (e.kind === 'end') game.ended = true;
    if (e.kind === 'abort') game.aborted = true;
    anomalies.forEach(a => game.anomalies.push(
      { kind: a, playerId: e.playerId, seq: e.seq, ts: nowMs }));
    game.anomalies = game.anomalies.slice(-20);
    game.updated = nowMs;
    if (env.RANKING)
      await env.RANKING.put(key, JSON.stringify(game),
        { expirationTtl: 90 * 86400 });
    return json({ ok: true, lastSeq: game.lastSeq,
      anomalies });
  }
  if (url.pathname === '/game' && request.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (!id || id.length > 80)
      return json({ ok: false, error: 'id' }, 400);
    let game = null;
    try {
      const raw = env.RANKING
        ? await env.RANKING.get('game:' + id) : null;
      game = raw ? JSON.parse(raw) : null;
    } catch (err) {}
    if (!game) return json({ ok: false, error: 'not-found' }, 404);
    return json({ ok: true, game });
  }
  if (url.pathname === '/anomalies' && request.method === 'GET') {
    const data = await loadRanking(env);
    return json({ ok: true,
      anomalies: (data.anomalies || []).slice(-50) });
  }
  return json({ ok: false, error: 'not-found' }, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
