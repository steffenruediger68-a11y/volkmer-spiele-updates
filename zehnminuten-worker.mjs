// 10 Minuten – Server-Schutz (1.57 Beta).
// Kostenloser Cloudflare Worker + KV, sparsam:
// geschrieben wird nur bei Match-Start, Levelwechsel,
// Finish/Raus und bei einem neuen/besseren
// Highscore-Eintrag. Kein Polling, keine Keys im Client.
//
// Volkmer: „Ja. Aber parallel dazu soll es auch über die
// Handys laufen. Falls etwas auffällt“ – der Server läuft
// PARALLEL zum Handy/MQTT-Weg, er ersetzt ihn nicht.
// Ehrliche Spieler verlieren bei Serverausfall nichts
// (Client-Queue + MQTT-Highscore bleibt). Auffälligkeiten
// (gefälschte Zeiten, Widersprüche Handy<->Server,
// doppelte Spiele, Replay) werden erkannt und im
// Anomalie-Protokoll festgehalten, nie still
// überschrieben.
//
// Ehrlich zur Sicherheit: Im Client steckt kein Geheimnis
// (eine APK kann jeder auslesen). Der Schutz ist
// Plausibilität (Zeit/Level/Aufgaben/Checkpoints),
// Abgleich mit dem serverseitigen Match-Protokoll,
// Replay-Schutz per Nonce und Rate-Limit – kein
// kryptografischer Beweis. Die Prüfsumme (sum) fängt
// nur versehentliche/konsistenzlose Änderungen ab.
'use strict';

var SERVICE = 'zehn-minuten-schutz';
var VERSION = '1.57';
var LEVEL_TASKS = [18, 19, 20, 22, 24];
var CUM_TASKS = [18, 37, 57, 79, 103];
var TOTAL_TASKS = 103;
var CHECKPOINTS = [120000, 240000, 360000, 480000, 600000];
// Mindest-Effektivzeiten (Wanduhr + Strafen) je
// geschafftem Level – großzügig unter ehrlichem Spiel
// (103 Aufgaben, ein guter Lauf liegt bei Minuten),
// aber klar über jeder Fälschung in Sekunden.
var MIN_LEVEL_MS = [25000, 55000, 90000, 130000, 180000];
// Unter dieser Zeit: zählen, aber als auffällig markieren.
var FAST_FLAG_MS = 300000;
var MAX_PLAYERS = 32;
var MAX_EVENTS_PER_PLAYER = 40;
var MAX_ANOMALIES_PER_DAY = 100;
var MATCH_TTL_S = 60 * 60 * 24 * 90; // 90 Tage
var NONCE_TTL_S = 60 * 60 * 24 * 60;

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
      'cache-control': 'no-store'
    }
  });
}
function normId(v) {
  var s = String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 8 ? s.slice(0, 4) + '-' + s.slice(4) : '';
}
function cleanName(v) {
  return String(v || '').replace(/[<>&"']/g, '').trim().slice(0, 24) ||
    'Spieler';
}
function cleanMatchId(v) {
  var s = String(v || '');
  return /^[A-Za-z0-9-]{4,64}$/.test(s) ? s : '';
}
function cleanNonce(v) {
  var s = String(v || '');
  return /^[A-Za-z0-9-]{8,80}$/.test(s) ? s : '';
}
function monthKeyBerlin(ts) {
  var d = new Date(ts);
  var parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit'
  }).format(d);
  return parts; // yyyy-mm
}
function dayKey(ts) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin', year: 'numeric',
    month: '2-digit', day: '2-digit'
  }).format(new Date(ts));
}
// Prüfsumme über die Kernfelder (FNV-1a, hex). Client
// rechnet dieselbe Summe (assets/server.js).
function checksum(fields) {
  var s = fields.join('|');
  var h = 0x811c9dc5;
  for (var i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ('0000000' + h.toString(16)).slice(-8);
}
function eventSum(b) {
  return checksum(['ev', b.kind, b.matchId, b.playerId,
    b.level, b.totalDone, b.finishElapsedMs || 0,
    b.elapsedMs || 0, b.nonce]);
}
function highscoreSum(b) {
  return checksum(['hs', b.playerId, b.matchId, b.timeMs,
    b.players, b.month, b.nonce]);
}

async function logAnomaly(env, now, entry) {
  // Sparsam: ein Schlüssel je Tag, Liste gedeckelt,
  // nur bei echter Auffälligkeit geschrieben.
  try {
    var key = 'anomaly:' + dayKey(now);
    var raw = await env.RANKING.get(key);
    var list = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) list = [];
    list.push(Object.assign({ ts: now }, entry));
    if (list.length > MAX_ANOMALIES_PER_DAY)
      list = list.slice(list.length - MAX_ANOMALIES_PER_DAY);
    await env.RANKING.put(key, JSON.stringify(list),
      { expirationTtl: MATCH_TTL_S });
  } catch (e) { /* Protokoll darf nie das Spiel bremsen */ }
}

function validateProgress(b) {
  // Rückgabe: Fehlertext oder ''
  var level = Math.round(+b.level || 0);
  var totalDone = Math.round(+b.totalDone || 0);
  var taskIndex = Math.round(+b.taskIndex || 0);
  if (level < 1 || level > 5) return 'level';
  if (totalDone < 0 || totalDone > TOTAL_TASKS)
    return 'totalDone';
  var before = level > 1 ? CUM_TASKS[level - 2] : 0;
  if (totalDone < before || totalDone > CUM_TASKS[level - 1])
    return 'totalDone-level';
  if (taskIndex < 0 || taskIndex > LEVEL_TASKS[level - 1])
    return 'taskIndex';
  if (totalDone !== before + Math.min(taskIndex,
      LEVEL_TASKS[level - 1]) &&
      !(b.kind === 'finish' && totalDone === TOTAL_TASKS))
    return 'taskIndex-totalDone';
  var errors = Math.round(+b.errors || 0);
  if (errors < 0 || errors > 500) return 'errors';
  return '';
}

async function handleMatchEvent(env, b, now) {
  var kind = String(b.kind || '');
  if (['start', 'progress', 'finish', 'out'].indexOf(kind) < 0)
    return json({ ok: false, error: 'kind' }, 400);
  var matchId = cleanMatchId(b.matchId);
  var playerId = normId(b.playerId);
  var nonce = cleanNonce(b.nonce);
  if (!matchId || !playerId || !nonce)
    return json({ ok: false, error: 'ids' }, 400);
  if (Math.round(+b.mode || 0) !== 10)
    return json({ ok: false, error: 'mode' }, 400);
  if (b.sum !== eventSum(b))
    return json({ ok: false, error: 'sum' }, 400);
  var startAt = Math.round(+b.startAt || 0);
  if (!startAt || startAt > now + 10 * 60000 ||
      startAt < now - 7 * 86400000)
    return json({ ok: false, error: 'startAt' }, 400);
  var players = (Array.isArray(b.players) ? b.players : [])
    .map(normId).filter(Boolean);
  players = players.filter(function (p, i) {
    return players.indexOf(p) === i;
  }).slice(0, MAX_PLAYERS);
  if (players.length < 2 || players.indexOf(playerId) < 0)
    return json({ ok: false, error: 'players' }, 400);
  var level = Math.round(+b.level || 0);
  var totalDone = Math.round(+b.totalDone || 0);
  var elapsedMs = Math.round(+b.elapsedMs || 0);
  var finishElapsedMs = Math.round(+b.finishElapsedMs || 0);
  if (kind !== 'start') {
    var perr = validateProgress(b);
    if (perr) {
      await logAnomaly(env, now, { type: 'progress-implausibel',
        matchId: matchId, playerId: playerId, kind: kind,
        detail: perr, level: level, totalDone: totalDone });
      return json({ ok: false, error: 'progress-' + perr }, 400);
    }
  }
  if (kind === 'progress' || kind === 'finish') {
    // Level geschafft heißt: Effektivzeit muss zum
    // Checkpoint passen (nicht zu früh, nicht zu spät).
    var doneLevel = kind === 'finish' ? 5 : level - 1;
    if (doneLevel >= 1) {
      if (elapsedMs < MIN_LEVEL_MS[doneLevel - 1] ||
          elapsedMs > CHECKPOINTS[doneLevel - 1] + 5000) {
        await logAnomaly(env, now, { type: 'zeit-implausibel',
          matchId: matchId, playerId: playerId, kind: kind,
          detail: 'level-' + doneLevel, elapsedMs: elapsedMs });
        return json({ ok: false, error: 'elapsed' }, 400);
      }
    }
  }
  if (kind === 'finish') {
    if (totalDone !== TOTAL_TASKS || level !== 5)
      return json({ ok: false, error: 'finish-tasks' }, 400);
    if (finishElapsedMs < MIN_LEVEL_MS[4] ||
        finishElapsedMs > CHECKPOINTS[4])
      return json({ ok: false, error: 'finish-time' }, 400);
    if (Math.abs(finishElapsedMs - elapsedMs) > 10000)
      return json({ ok: false, error: 'finish-elapsed' }, 400);
  }

  var key = 'match:' + matchId;
  var raw = await env.RANKING.get(key);
  var rec = raw ? JSON.parse(raw) : null;
  if (!rec) {
    rec = { matchId: matchId, mode: 10, startAt: startAt,
      players: players, byPlayer: {}, nonces: {},
      createdAt: now, updatedAt: now };
  } else {
    // Widerspruch: gleiches Match, andere Spieler/Startzeit
    // wird protokolliert, der erste Stand bleibt stehen.
    var samePlayers = rec.players.length === players.length &&
      rec.players.every(function (p) {
        return players.indexOf(p) >= 0;
      });
    if (!samePlayers || Math.abs(rec.startAt - startAt) > 60000) {
      await logAnomaly(env, now, { type: 'match-widerspruch',
        matchId: matchId, playerId: playerId, kind: kind,
        detail: !samePlayers ? 'spieler' : 'startAt' });
      return json({ ok: false, error: 'match-conflict',
        anomaly: true }, 409);
    }
  }
  if (rec.nonces[nonce]) {
    // Replay: gleiche Nonce zählt nie doppelt.
    return json({ ok: false, error: 'replay' }, 409);
  }
  var mine = rec.byPlayer[playerId] || {
    id: playerId, name: cleanName(b.name), level: 1,
    totalDone: 0, errors: 0, status: 'playing',
    levelTimes: {}, events: 0, finishElapsedMs: 0
  };
  if (mine.events >= MAX_EVENTS_PER_PLAYER)
    return json({ ok: false, error: 'rate-limit' }, 429);
  // Monotonie / Widerspruch zum bisherigen Stand:
  // Fortschritt geht nie zurück, nach Finish/Raus kommt
  // kein Progress mehr, Finish-Zeit ändert sich nie.
  var conflict = '';
  if (totalDone < mine.totalDone) conflict = 'totalDone-zurueck';
  if ((mine.status === 'finished' || mine.status === 'out') &&
      kind === 'progress') conflict = 'progress-nach-ende';
  if (kind === 'finish' && mine.status === 'finished' &&
      mine.finishElapsedMs !== finishElapsedMs)
    conflict = 'finish-zeit-geaendert';
  if (kind === 'out' && mine.status === 'finished')
    conflict = 'raus-nach-finish';
  if (conflict) {
    await logAnomaly(env, now, { type: 'fortschritt-widerspruch',
      matchId: matchId, playerId: playerId, kind: kind,
      detail: conflict, totalDone: totalDone,
      storedTotalDone: mine.totalDone,
      finishElapsedMs: finishElapsedMs,
      storedFinishElapsedMs: mine.finishElapsedMs });
    return json({ ok: false, error: 'conflict',
      anomaly: true, detail: conflict }, 409);
  }
  if (kind === 'finish' && mine.status === 'finished' &&
      mine.finishElapsedMs === finishElapsedMs) {
    // Doppeltes Finish mit gleicher Zeit: idempotent,
    // zählt einmal, kein zweiter Eintrag.
    return json({ ok: true, duplicate: true });
  }
  rec.nonces[nonce] = 1;
  mine.events++;
  mine.name = cleanName(b.name) || mine.name;
  mine.level = Math.max(mine.level, level || 1);
  mine.totalDone = Math.max(mine.totalDone, totalDone);
  mine.errors = Math.max(mine.errors,
    Math.round(+b.errors || 0));
  mine.lastElapsedMs = elapsedMs;
  mine.updatedAt = now;
  if (kind === 'progress' && level > 1 && elapsedMs)
    mine.levelTimes[level - 1] = elapsedMs;
  if (kind === 'finish') {
    mine.status = 'finished';
    mine.levelTimes[5] = finishElapsedMs;
    mine.finishElapsedMs = finishElapsedMs;
    mine.finishedAt = now;
  }
  if (kind === 'out') {
    mine.status = 'out';
    mine.outReason = String(b.outReason || 'checkpoint')
      .slice(0, 20);
  }
  rec.byPlayer[playerId] = mine;
  rec.updatedAt = now;
  await env.RANKING.put(key, JSON.stringify(rec),
    { expirationTtl: MATCH_TTL_S });
  return json({ ok: true, kind: kind,
    status: mine.status, totalDone: mine.totalDone });
}

async function handleHighscore(env, b, now) {
  var playerId = normId(b.playerId);
  var matchId = cleanMatchId(b.matchId);
  var nonce = cleanNonce(b.nonce);
  if (!playerId || !matchId || !nonce)
    return json({ ok: false, error: 'ids' }, 400);
  if (Math.round(+b.mode || 0) !== 10)
    return json({ ok: false, error: 'mode' }, 400);
  if (b.sum !== highscoreSum(b))
    return json({ ok: false, error: 'sum' }, 400);
  var timeMs = Math.round(+b.timeMs || 0);
  var players = Math.round(+b.players || 0);
  var month = String(b.month || '');
  var date = Math.round(+b.date || 0) || now;
  if (players < 2 || players > MAX_PLAYERS)
    return json({ ok: false, error: 'players' }, 400);
  if (!/^\d{4}-\d{2}$/.test(month) ||
      month !== monthKeyBerlin(date))
    return json({ ok: false, error: 'month' }, 400);
  if (date > now + 10 * 60000 || date < now - 30 * 86400000)
    return json({ ok: false, error: 'date' }, 400);
  if (timeMs > CHECKPOINTS[4] || timeMs <= 0)
    return json({ ok: false, error: 'time' }, 400);
  if (timeMs < MIN_LEVEL_MS[4]) {
    await logAnomaly(env, now, { type: 'highscore-zu-schnell',
      matchId: matchId, playerId: playerId, timeMs: timeMs });
    return json({ ok: false, error: 'time-implausible',
      anomaly: true }, 400);
  }
  // Level-Zeiten (falls mitgeschickt) müssen monoton und
  // checkpoint-plausibel sein und zur Endzeit passen.
  var levelTimes = b.levelTimes || {};
  var prev = 0;
  for (var l = 1; l <= 5; l++) {
    var lt = Math.round(+levelTimes[l] || 0);
    if (!lt) continue;
    if (lt < MIN_LEVEL_MS[l - 1] ||
        lt > CHECKPOINTS[l - 1] + 5000 || lt < prev) {
      await logAnomaly(env, now, { type: 'levelzeit-implausibel',
        matchId: matchId, playerId: playerId,
        detail: 'level-' + l, elapsedMs: lt });
      return json({ ok: false, error: 'level-time',
        anomaly: true }, 400);
    }
    prev = lt;
  }
  if (levelTimes[5] &&
      Math.abs(Math.round(+levelTimes[5]) - timeMs) > 10000)
    return json({ ok: false, error: 'level5-time' }, 400);

  // Replay-Schutz: Nonce zählt genau einmal.
  var nonceKey = 'nonce:' + nonce;
  if (await env.RANKING.get(nonceKey))
    return json({ ok: false, error: 'replay' }, 409);

  var pkey = 'player:' + playerId;
  var praw = await env.RANKING.get(pkey);
  var entry = praw ? JSON.parse(praw) : null;
  // Doppeltes Spiel: gleiches Match schon eingereicht.
  if (entry && entry.matches && entry.matches[matchId]) {
    var prevMatch = entry.matches[matchId];
    if (prevMatch.timeMs === timeMs) {
      await env.RANKING.put(nonceKey, '1',
        { expirationTtl: NONCE_TTL_S });
      return json({ ok: true, duplicate: true,
        verified: verified });
    }
    await logAnomaly(env, now, { type: 'doppeltes-spiel',
      matchId: matchId, playerId: playerId, timeMs: timeMs,
      storedTimeMs: prevMatch.timeMs });
    return json({ ok: false, error: 'duplicate-match',
      anomaly: true }, 409);
  }

  // Abgleich mit dem Match-Protokoll (parallel Handy):
  // Widerspruch = nicht zählen + protokollieren.
  // Fehlt das Protokoll (Server war aus / Queue), zählt
  // der Eintrag als plausibel, aber nicht match-verifiziert
  // – ehrliche Spieler verlieren nichts.
  var verified = 'plausibel';
  var mraw = await env.RANKING.get('match:' + matchId);
  if (mraw) {
    var rec = JSON.parse(mraw);
    var mine = rec.byPlayer && rec.byPlayer[playerId];
    var conflict = '';
    if (rec.players.indexOf(playerId) < 0)
      conflict = 'spieler-nicht-im-match';
    else if (rec.players.length !== players)
      conflict = 'spieleranzahl';
    else if (!mine || mine.status !== 'finished')
      conflict = 'kein-finish-im-protokoll';
    else if (Math.abs(mine.finishElapsedMs - timeMs) > 2000)
      conflict = 'finish-zeit-abweichung';
    if (conflict) {
      await logAnomaly(env, now, { type: 'highscore-widerspruch',
        matchId: matchId, playerId: playerId,
        detail: conflict, timeMs: timeMs,
        storedFinishElapsedMs: mine ? mine.finishElapsedMs : 0 });
      return json({ ok: false, error: 'conflict',
        anomaly: true, detail: conflict }, 409);
    }
    verified = 'match';
  }

  var fast = timeMs < FAST_FLAG_MS;
  if (fast) {
    await logAnomaly(env, now, { type: 'highscore-sehr-schnell',
      matchId: matchId, playerId: playerId, timeMs: timeMs,
      detail: 'gezaehlt-aber-markiert' });
  }
  var aliases = (Array.isArray(b.aliases) ? b.aliases : [])
    .map(normId).filter(function (a) {
      return a && a !== playerId;
    }).slice(0, 8);
  var candidate = { id: playerId, name: cleanName(b.name),
    mode: 10, timeMs: timeMs, players: players, date: date,
    month: month, matchId: matchId, verified: verified,
    fast: fast };
  if (!entry) {
    entry = { id: playerId, name: candidate.name,
      aliases: aliases, best: null,
      monthly: {}, matches: {}, updatedAt: now };
  }
  entry.name = candidate.name;
  aliases.forEach(function (a) {
    if (entry.aliases.indexOf(a) < 0) entry.aliases.push(a);
  });
  entry.matches = entry.matches || {};
  entry.matches[matchId] = { timeMs: timeMs, date: date };
  // Match-Liste deckeln (KV sparen), neueste behalten.
  var mkeys = Object.keys(entry.matches);
  if (mkeys.length > 50) {
    mkeys.sort(function (x, y) {
      return entry.matches[x].date - entry.matches[y].date;
    });
    mkeys.slice(0, mkeys.length - 50).forEach(function (k) {
      delete entry.matches[k];
    });
  }
  // Nie still überschreiben: nur der bessere Eintrag
  // ersetzt den alten, ein schlechterer lässt ihn stehen.
  var improvedAll = !entry.best ||
    timeMs < entry.best.timeMs ||
    (timeMs === entry.best.timeMs &&
     players > entry.best.players);
  if (improvedAll) entry.best = candidate;
  var curMonth = entry.monthly[month];
  var improvedMonth = !curMonth || timeMs < curMonth.timeMs ||
    (timeMs === curMonth.timeMs && players > curMonth.players);
  if (improvedMonth) entry.monthly[month] = candidate;
  // Alte Monate aufräumen (nur laufender + Vormonat).
  Object.keys(entry.monthly).forEach(function (mk) {
    if (mk < month) {
      var keep = monthKeyBerlin(now - 32 * 86400000);
      if (mk < keep) delete entry.monthly[mk];
    }
  });
  entry.updatedAt = now;
  await env.RANKING.put(pkey, JSON.stringify(entry));
  await env.RANKING.put(nonceKey, '1',
    { expirationTtl: NONCE_TTL_S });
  return json({ ok: true, verified: verified, fast: fast,
    improvedAll: improvedAll, improvedMonth: improvedMonth,
    best: entry.best, monthlyBest: entry.monthly[month] });
}

async function handleRanking(env, url, now) {
  var month = url.searchParams.get('month') ||
    monthKeyBerlin(now);
  if (!/^\d{4}-\d{2}$/.test(month))
    return json({ ok: false, error: 'month' }, 400);
  var list = await env.RANKING.list(
    { prefix: 'player:', limit: 200 });
  var all = [], monthly = [];
  for (var i = 0; i < list.keys.length; i++) {
    var raw = await env.RANKING.get(list.keys[i].name);
    if (!raw) continue;
    var e = JSON.parse(raw);
    if (e.best) all.push(Object.assign({}, e.best,
      { aliases: e.aliases || [] }));
    if (e.monthly && e.monthly[month])
      monthly.push(Object.assign({}, e.monthly[month],
        { aliases: e.aliases || [] }));
  }
  function sortFn(a, b) {
    return a.timeMs - b.timeMs || b.players - a.players ||
      a.date - b.date;
  }
  all.sort(sortFn); monthly.sort(sortFn);
  return json({ ok: true, serverChecked: true, month: month,
    entries: all.slice(0, 100),
    monthly: monthly.slice(0, 100) });
}

async function handleMatch(env, url) {
  var matchId = cleanMatchId(url.searchParams.get('matchId'));
  if (!matchId) return json({ ok: false, error: 'matchId' }, 400);
  var raw = await env.RANKING.get('match:' + matchId);
  if (!raw) return json({ ok: true, found: false });
  var rec = JSON.parse(raw);
  delete rec.nonces; // Nonces nie herausgeben
  return json({ ok: true, found: true, match: rec });
}

async function handleAnomalies(env, url, now) {
  var day = url.searchParams.get('day') || dayKey(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day))
    return json({ ok: false, error: 'day' }, 400);
  var raw = await env.RANKING.get('anomaly:' + day);
  return json({ ok: true, day: day,
    anomalies: raw ? JSON.parse(raw) : [] });
}

export default {
  async fetch(request, env) {
    var now = Date.now();
    var url = new URL(request.url);
    if (request.method === 'OPTIONS')
      return json({ ok: true });
    if (!env.RANKING)
      return json({ ok: false, error: 'kv-binding-fehlt' }, 500);
    try {
      if (request.method === 'GET' && url.pathname === '/health')
        return json({ ok: true, service: SERVICE,
          version: VERSION, kv: true });
      if (request.method === 'GET' && url.pathname === '/ranking')
        return await handleRanking(env, url, now);
      if (request.method === 'GET' && url.pathname === '/match')
        return await handleMatch(env, url);
      if (request.method === 'GET' &&
          url.pathname === '/anomalies')
        return await handleAnomalies(env, url, now);
      if (request.method === 'POST' &&
          (url.pathname === '/match-event' ||
           url.pathname === '/highscore')) {
        var text = await request.text();
        if (text.length > 8192)
          return json({ ok: false, error: 'too-large' }, 413);
        var body;
        try { body = JSON.parse(text); }
        catch (e) {
          return json({ ok: false, error: 'json' }, 400);
        }
        if (url.pathname === '/match-event')
          return await handleMatchEvent(env, body, now);
        return await handleHighscore(env, body, now);
      }
      return json({ ok: false, error: 'not-found' }, 404);
    } catch (e) {
      return json({ ok: false, error: 'server' }, 500);
    }
  }
};

// Nur für lokale Tests (worker.test.mjs).
export var _internals = {
  checksum: checksum, eventSum: eventSum,
  highscoreSum: highscoreSum, normId: normId,
  monthKeyBerlin: monthKeyBerlin,
  MIN_LEVEL_MS: MIN_LEVEL_MS, FAST_FLAG_MS: FAST_FLAG_MS
};
