// Schiffe versenken Server-Schutz (3.44)
// Kostenloser Cloudflare Worker, KV-Binding: SCHIFFE
// - POST /result : Online-Ergebnis mit Plausibilitaetspruefung + Replay-Schutz
// - POST /shots  : Schuss-Batch parallel zum Handy/MQTT-Spiel, Vergleich/Auffaelligkeiten
// - GET  /highscore, GET /health
// Ehrlich: Client bleibt manipulierbar; geprueft wird Plausibilitaet,
// doppelte Spiele/Schuesse und Widersprueche werden protokolliert,
// nie still ueberschrieben. Handy/MQTT bleibt der Spielweg (Fallback).
const VERSION = '3.44';
const POINTS = [10, 6, 4, 2];
const FLEET_CELLS = 17; // 5+4+3+3+2

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
  });
}
function cleanName(n) {
  return String(n || '').replace(/[<>"'&]/g, '').trim().slice(0, 24) || 'Spieler';
}
function cleanId(s, max = 80) {
  const v = String(s || '');
  return /^[A-Za-z0-9._-]{3,80}$/.test(v) ? v.slice(0, max) : null;
}
function intIn(v, lo, hi) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
}

async function logAnomaly(env, kind, detail) {
  // Nur bei Auffaelligkeit schreiben (KV sparen), nie ueberschreiben.
  const key = 'anomaly:' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);
  try {
    await env.SCHIFFE.put(key, JSON.stringify({ kind, at: Date.now(), ...detail }),
      { expirationTtl: 90 * 24 * 3600 });
  } catch (e) { /* Protokoll darf nie das Spiel stoeren */ }
}

async function handleResult(req, env) {
  let b;
  try { b = await req.json(); } catch (e) { return json({ ok: false, error: 'json' }, 400); }
  const matchId = cleanId(b.matchId);
  const playerId = cleanId(b.playerId);
  const placement = intIn(b.placement, 1, 4);
  const playerCount = intIn(b.playerCount, 2, 4);
  const shots = intIn(b.shots, 0, 300);
  const hits = intIn(b.hits, 0, FLEET_CELLS * 3);
  const points = intIn(b.points, 0, 1000);
  const ts = Number(b.ts) || 0;
  const now = Date.now();
  if (!matchId || !playerId || placement == null || playerCount == null ||
      shots == null || hits == null || points == null) {
    return json({ ok: false, error: 'fields' }, 400);
  }
  // Plausibilitaet: Punkte passen zur Platzierung, Treffer <= Schuesse,
  // Platzierung innerhalb der Spielerzahl, Zeit nicht aus der Zukunft,
  // Nachmeldung bis 90 Tage erlaubt (ehrliche Spieler verlieren nichts).
  const problems = [];
  if (placement > playerCount) problems.push('placement>playerCount');
  if (points !== POINTS[placement - 1]) problems.push('points!=placement');
  if (hits > shots) problems.push('hits>shots');
  if (hits > FLEET_CELLS * (playerCount - 1)) problems.push('hits>fleetCells');
  if (ts > now + 24 * 3600 * 1000) problems.push('ts-future');
  if (ts < now - 90 * 24 * 3600 * 1000) problems.push('ts-too-old');
  if (b.sunk != null && intIn(b.sunk, 0, 5 * (playerCount - 1)) == null) problems.push('sunk-range');
  if (problems.length) {
    await logAnomaly(env, 'result-implausible', { matchId, playerId, problems });
    return json({ ok: false, error: 'implausible', problems }, 422);
  }
  const rKey = 'result:' + matchId + ':' + playerId;
  const existing = await env.SCHIFFE.get(rKey, 'json');
  if (existing) {
    const same = existing.placement === placement && existing.points === points &&
      existing.shots === shots && existing.hits === hits;
    if (!same) {
      await logAnomaly(env, 'result-conflict', { matchId, playerId,
        stored: existing, reported: { placement, points, shots, hits } });
      return json({ ok: false, error: 'conflict', anomaly: true }, 409);
    }
    return json({ ok: true, duplicate: true }, 409); // Replay: schon gezaehlt
  }
  const record = { matchId, playerId, name: cleanName(b.name), placement,
    playerCount, shots, hits, points, ts, at: now };
  await env.SCHIFFE.put(rKey, JSON.stringify(record),
    { expirationTtl: 365 * 24 * 3600 });
  // Spieler-Summe + Index (2 weitere Schreibzugriffe, nur pro Ergebnis)
  const pKey = 'player:' + playerId;
  const p = (await env.SCHIFFE.get(pKey, 'json')) ||
    { playerId, name: record.name, points: 0, wins: 0, games: 0, updated: 0 };
  p.name = record.name;
  p.points += points;
  if (placement === 1) p.wins++;
  p.games++;
  p.updated = now;
  await env.SCHIFFE.put(pKey, JSON.stringify(p));
  const index = (await env.SCHIFFE.get('hs:index', 'json')) || {};
  index[playerId] = p;
  await env.SCHIFFE.put('hs:index', JSON.stringify(index));
  return json({ ok: true, counted: true });
}

async function handleShots(req, env) {
  let b;
  try { b = await req.json(); } catch (e) { return json({ ok: false, error: 'json' }, 400); }
  const matchId = cleanId(b.matchId);
  if (!matchId || !Array.isArray(b.shots) || !b.shots.length || b.shots.length > 200) {
    return json({ ok: false, error: 'fields' }, 400);
  }
  const mKey = 'match:' + matchId;
  const match = (await env.SCHIFFE.get(mKey, 'json')) ||
    { matchId, shots: {}, cells: {}, hitsByTarget: {}, sunkByTarget: {}, anomalies: 0 };
  let accepted = 0, duplicates = 0;
  const anomalies = [];
  for (const s of b.shots) {
    const seq = intIn(s.seq, 1, 10000);
    const x = intIn(s.x, 0, 9), y = intIn(s.y, 0, 9);
    const shooter = cleanName(s.shooter), target = cleanName(s.target);
    const result = ['miss', 'hit', 'sunk'].includes(s.result) ? s.result : null;
    if (seq == null || x == null || y == null || !result) {
      anomalies.push({ seq: s.seq, kind: 'shot-invalid' });
      continue;
    }
    const prev = match.shots[seq];
    if (prev) {
      if (prev.shooter === shooter && prev.target === target &&
          prev.x === x && prev.y === y && prev.result === result) {
        duplicates++;
      } else {
        anomalies.push({ seq, kind: 'shot-conflict', stored: prev,
          reported: { shooter, target, x, y, result } });
      }
      continue; // nie still ueberschreiben
    }
    const cellKey = shooter + '>' + target + ':' + x + ',' + y;
    if (match.cells[cellKey]) {
      anomalies.push({ seq, kind: 'shot-cell-duplicate', cell: cellKey });
      continue;
    }
    if (result !== 'miss') {
      const h = (match.hitsByTarget[target] || 0) + 1;
      if (h > FLEET_CELLS) {
        anomalies.push({ seq, kind: 'hit-impossible', target, hits: h });
        continue;
      }
      match.hitsByTarget[target] = h;
      if (result === 'sunk') {
        const sk = (match.sunkByTarget[target] || 0) + 1;
        if (sk > 5) {
          anomalies.push({ seq, kind: 'sunk-impossible', target, sunk: sk });
          continue;
        }
        match.sunkByTarget[target] = sk;
      }
    }
    match.shots[seq] = { shooter, target, x, y, result };
    match.cells[cellKey] = seq;
    accepted++;
  }
  // Luecken = moeglicherweise verlorene Schuesse (nur melden, nicht sperren)
  const seqs = Object.keys(match.shots).map(Number).sort((a, b2) => a - b2);
  let gaps = 0;
  for (let i = 1; i < seqs.length; i++) gaps += Math.max(0, seqs[i] - seqs[i - 1] - 1);
  match.anomalies += anomalies.length;
  match.updated = Date.now();
  if (accepted || anomalies.length) {
    await env.SCHIFFE.put(mKey, JSON.stringify(match),
      { expirationTtl: 90 * 24 * 3600 });
  }
  if (anomalies.length) {
    await logAnomaly(env, 'shots', { matchId, anomalies: anomalies.slice(0, 20) });
  }
  return json({ ok: true, accepted, duplicates, gaps,
    anomalies: anomalies.map(a => ({ seq: a.seq, kind: a.kind })) });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') {
      return new Response(null, { headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type' } });
    }
    if (url.pathname === '/health') return json({ ok: true, version: VERSION, game: 'schiffe' });
    if (url.pathname === '/result' && req.method === 'POST') return handleResult(req, env);
    if (url.pathname === '/shots' && req.method === 'POST') return handleShots(req, env);
    if (url.pathname === '/highscore' && req.method === 'GET') {
      const index = (await env.SCHIFFE.get('hs:index', 'json')) || {};
      const list = Object.values(index)
        .sort((a, b) => b.points - a.points || b.wins - a.wins || a.updated - b.updated)
        .slice(0, 100)
        .map(p => ({ name: p.name, points: p.points, wins: p.wins, games: p.games }));
      return json({ ok: true, list });
    }
    return json({ ok: false, error: 'not-found' }, 404);
  },
};
