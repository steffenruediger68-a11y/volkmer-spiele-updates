// Button of Death – Server-Worker (Cloudflare Worker + KV).
//
// Ein globales Spiel, bis 256 Spieler, kein Host. Der Server
// (dieser Worker) ist die einzige Wahrheit fuer Reihenfolge,
// Alarm, Deadline und Zaehler. Client-Zeiten werden nie
// geglaubt, nur die Serverzeit (Date.now() im Worker).
//
// Regeln (serverseitig erzwungen):
// - Beitritt jederzeit (bis 256 in der Runde), neue Spieler
//   ans Ende der Reihe. Rotation in Beitritts-Reihenfolge;
//   niemand ist zweimal direkt hintereinander dran, wenn
//   mehr als ein Spieler spielbereit ist.
// - Alarm zufaellig 10 Minuten bis 6 Stunden nach Zugbeginn.
//   Nachts 22-7 Uhr (Europe/Berlin) keine Alarme: ein Alarm
//   startet fruehestens 07:00 und spaetestens 21:50 Berliner
//   Zeit, damit auch die Deadline (Alarm + 10 Minuten)
//   spaetestens 22:00 liegt. Faellt die Zufallszeit in die
//   Nacht, wird neu gewuerfelt; geht das nicht (z. B. Zug
//   beginnt abends/nachts), kommt der Alarm am naechsten
//   Morgen 07:10-08:00 Berliner Zeit (dann ausnahmsweise
//   mehr als 6 Stunden Abstand – Nachtruhe geht vor).
// - Deadline 10 Minuten nach Alarm. Druecken in diesem
//   Fenster: Erfolg, Zaehler +1, naechster Spieler.
//   Handy aus / nicht gedrueckt: Deadline laeuft serverseitig
//   weiter, danach Runde vorbei, alle tot, Versager wird
//   gezeigt (failer / lastRound) und in der Mordliste
//   (fails) gezaehlt. Highscore = erfolgreiche Druecker
//   (presses), gesamt ueber alle Runden.
// - Chat fuer alle in der laufenden Runde (+ Systemmeldungen
//   mit code-Feld, damit der Client DE/EN anzeigen kann).
// - Presence: online = in den letzten 120 s gesehen
//   (Poll/Join/Chat/Press zaehlen als Lebenszeichen).
// - Pause selbst: 1x pro Berliner Kalendertag, per /resume
//   beenden. Waehrend der Pause wird man in der Rotation
//   uebersprungen. Nicht pausierbar waehrend des eigenen
//   aktiven Alarms (kein Ausweichen). Pause >= 12 Stunden:
//   Kick aus der Runde + Systemmeldung. 2 Kicks = 48 h Ban
//   (Kickzaehler danach zurueckgesetzt).
// - Echtzeit: Polling (POST /poll bzw. GET /state) plus
//   MQTT-Notice clientseitig: jede Mutation antwortet mit
//   notice {seq, event, ...}; der Client veroeffentlicht das
//   per MQTT, andere Clients pollen daraufhin sofort. Der
//   Worker selbst spricht kein MQTT.
//
// Identitaet: Client sendet id (Spiele-ID XXXX-XXXX, auch
// Gast-IDs 8-64 Zeichen) + name. Gespeichert wird nur der
// SHA-256-Hash der ID (mit Domain-Salz), nie die ID selbst;
// oeffentlich sichtbar ist nur eine kurze publicId (erste
// 12 Hex-Zeichen des Hashs). Wer die publicId kennt, kann
// sich damit nicht einloggen (der Server hasht die gesendete
// ID immer erneut).
//
// API (JSON, CORS offen):
//   GET  /health                       -> {ok:true}
//   GET  /state[?id=..&since=<seq>]    -> Spielstand
//   POST /poll   {id, name}            -> Herzschlag + Stand
//   POST /join   {id, name}            -> beitreten / neue
//        Runde starten, wenn keine laeuft (Starter ist dabei
//        und als Erster dran)
//   (kein /leave: Start = dabei, man kann nicht raus)
//   POST /press  {id, turnSeq}         -> Button druecken
//        (idempotent: gleicher turnSeq vom gleichen Spieler
//        zaehlt nur einmal, Wiederholung -> already:true)
//   POST /pause  {id}                  -> Pause starten
//   POST /resume {id}                  -> Pause beenden
//   POST /chat   {id, name, text}      -> Chat (nur in Runde)
//   GET  /chat?sinceSeq=<n>            -> neue Chatnachrichten
//   GET  /highscores                   -> presses + Mordliste
// Fehler: {ok:false, error, code} mit 400/403/404/405/409/
// 413/429/503.
//
// Speicher: genau ein KV-Key "state:v1" im Binding BUTTON.
// Ehrliche Grenzen: KV ist eventually consistent (frischer
// Stand kann an einem anderen Standort bis ca. 30-60 s alt
// sein) und kennt keine Transaktionen – zwei gleichzeitige
// Schreibzugriffe koennen sich in seltenen Faellen
// ueberholen (letzter gewinnt). Presence ist deshalb
// ungefaehr, der 10-Minuten-Alarm vertraegt die Verzoegerung.
// Presence-Herzschlaege werden hoechstens alle 45 s pro
// Spieler in KV geschrieben (Free-Limit Schreibzugriffe).
// Kein Logging von IDs/Namen/Texten (kein console.log).
//
// Test-Overrides per Worker-Variable (nur zum Ausprobieren,
// danach wieder loeschen!): ALARM_MIN_MINUTES,
// ALARM_MAX_MINUTES, DEADLINE_MINUTES (Dezimalzahlen erlaubt,
// Nachtregel gilt weiter).

const MAX_PLAYERS = 256;
const CHAT_KEEP = 200;
const CHAT_MAX_LEN = 280;
const NAME_MAX_LEN = 24;
const ONLINE_MS = 120 * 1000;
const HEARTBEAT_WRITE_MS = 45 * 1000;
const PAUSE_KICK_MS = 12 * 3600 * 1000;
const BAN_MS = 48 * 3600 * 1000;
const KICKS_FOR_BAN = 2;
const NIGHT_START_MIN = 21 * 60 + 50; // letzter Alarmstart 21:50
const NIGHT_END_MIN = 7 * 60; // erster Alarmstart 07:00
const MAX_BODY = 8 * 1024;
const KV_KEY = 'state:v1';
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SPIELE_ID_RE = /^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/;

// Rate-Limit Best-Effort pro Worker-Isolate (keine KV-Kosten).
const RATE = { GET: 240, POST: 120 }; // pro IP und Minute
const rateBuckets = new Map();
function rateLimited(method, ip, now) {
  const limit = RATE[method];
  if (!limit || !ip) return false;
  const key = method + ':' + ip;
  let b = rateBuckets.get(key);
  if (!b || now - b.start >= 60000) {
    b = { start: now, n: 0 };
    rateBuckets.set(key, b);
  }
  b.n++;
  if (rateBuckets.size > 10000) {
    for (const [k, v] of rateBuckets)
      if (now - v.start >= 60000) rateBuckets.delete(k);
  }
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
function bad(error, code, status, extra) {
  return json(Object.assign({ ok: false, error, code }, extra || {}),
    status || 400);
}

// ---------- Europe/Berlin ----------
const berlinFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
function berlinParts(ms) {
  const p = {};
  for (const part of berlinFmt.formatToParts(new Date(ms)))
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  return p; // {year, month, day, hour, minute, second}
}
function berlinDayKey(ms) {
  const p = berlinParts(ms);
  return p.year + '-' + String(p.month).padStart(2, '0') + '-' +
    String(p.day).padStart(2, '0');
}
function berlinMinutes(ms) {
  const p = berlinParts(ms);
  return p.hour * 60 + p.minute;
}
function berlinOffsetMs(ms) {
  const p = berlinParts(ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day,
    p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}
// Berliner Wandzeit -> UTC-ms (DST-sicher, zweimal gerechnet).
function berlinToUtc(year, month, day, hour, minute) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let utc = guess - berlinOffsetMs(guess);
  utc = guess - berlinOffsetMs(utc);
  return utc;
}
function alarmStartAllowed(ms) {
  const m = berlinMinutes(ms);
  return m >= NIGHT_END_MIN && m <= NIGHT_START_MIN;
}
function nextMorningAlarm(now) {
  const p = berlinParts(now);
  let cand = berlinToUtc(p.year, p.month, p.day, 7, 0);
  if (cand <= now) {
    const next = new Date(Date.UTC(p.year, p.month - 1, p.day) + 86400000);
    cand = berlinToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1,
      next.getUTCDate(), 7, 0);
  }
  // 07:10-08:00, nicht fuer alle exakt gleich.
  return cand + (10 + Math.random() * 50) * 60000;
}
function scheduleAlarm(now, cfg) {
  for (let i = 0; i < 24; i++) {
    const delayMin = cfg.alarmMinMin +
      Math.random() * (cfg.alarmMaxMin - cfg.alarmMinMin);
    const cand = now + delayMin * 60000;
    if (alarmStartAllowed(cand)) return Math.round(cand);
  }
  return Math.round(nextMorningAlarm(now));
}
function config(env) {
  const num = (v, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : dflt;
  };
  const cfg = {
    alarmMinMin: num(env && env.ALARM_MIN_MINUTES, 10),
    alarmMaxMin: num(env && env.ALARM_MAX_MINUTES, 360),
    deadlineMin: num(env && env.DEADLINE_MINUTES, 10),
  };
  if (cfg.alarmMaxMin < cfg.alarmMinMin)
    cfg.alarmMaxMin = cfg.alarmMinMin;
  return cfg;
}

// ---------- Identitaet / Validierung ----------
async function hashId(id) {
  const data = new TextEncoder().encode('button-of-death:' + id);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest),
    b => b.toString(16).padStart(2, '0')).join('');
}
function normId(v) {
  if (typeof v !== 'string') return '';
  const id = v.trim();
  if (SPIELE_ID_RE.test(id)) return id.toUpperCase();
  return ID_RE.test(id) ? id : '';
}
function normName(v) {
  if (typeof v !== 'string') return '';
  const name = v.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return name.length >= 1 && name.length <= NAME_MAX_LEN ? name : '';
}
function normText(v) {
  if (typeof v !== 'string') return '';
  const text = v.replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return text.length >= 1 && text.length <= CHAT_MAX_LEN ? text : '';
}

// ---------- Zustand ----------
function freshState() {
  return {
    version: 1,
    seq: 0,
    chatSeq: 0,
    lastEvent: null,
    round: {
      id: 0, status: 'waiting', // waiting | active | over
      startedAt: null, endedAt: null,
      queue: [], current: null, turnSeq: 0,
      alarmAt: null, deadlineAt: null,
      presses: 0, failer: null, mode: 'alle',
      eliminations: [], winner: null,
    },
    lastRound: null,
    lastPress: null, // {turnSeq, hash, at} fuer Idempotenz
    players: {}, // hash -> Spieler (Registry ueber Runden)
    chat: [],
    anomalies: [], // Auffaelligkeiten Server vs Handy (max 50)
    seenReports: [], // Replay-Schutz /report (max 200)
  };
}
function newPlayer(name, now) {
  return {
    name, joinedAt: now, lastSeenAt: now, lastChatAt: 0,
    inRound: false, roundPresses: 0,
    presses: 0, fails: 0, kicks: 0, banUntil: 0,
    paused: false, pauseStartedAt: null, pauseDay: '',
    roundJoinedAt: null, eliminations: 0, wins: 0,
    longestRoundMs: 0, lastRoundMs: 0, totalRoundMs: 0,
    pressesAlle: 0, pressesAusscheiden: 0,
    longestRoundMsAlle: 0, longestRoundMsAusscheiden: 0,
  };
}
function touch(state, event, now) {
  state.seq++;
  state.lastEvent = { type: event, at: now, seq: state.seq };
}
function systemMsg(state, code, name, text, now) {
  state.chatSeq++;
  state.chat.push({
    seq: state.chatSeq, system: true, code,
    publicId: null, name: name || 'System', text, at: now,
  });
  if (state.chat.length > CHAT_KEEP)
    state.chat = state.chat.slice(-CHAT_KEEP);
}
function eligible(state, hash, now) {
  const p = state.players[hash];
  return !!p && p.inRound && !p.paused && p.banUntil <= now;
}
function assignTurn(state, hash, now, cfg) {
  const r = state.round;
  r.current = hash;
  r.turnSeq++;
  r.alarmAt = scheduleAlarm(now, cfg);
  r.deadlineAt = r.alarmAt + Math.round(cfg.deadlineMin * 60000);
}
// Naechster Spielbereiter in Reihenfolge ab fromHash
// (ausschliesslich), sonst fromHash selbst, sonst null.
function nextEligible(state, fromHash, now) {
  const q = state.round.queue;
  const start = q.indexOf(fromHash);
  for (let i = 1; i <= q.length; i++) {
    const h = q[(start + i) % q.length];
    if (h !== fromHash && eligible(state, h, now)) return h;
  }
  return eligible(state, fromHash, now) ? fromHash : null;
}
function firstEligible(state, now) {
  for (const h of state.round.queue)
    if (eligible(state, h, now)) return h;
  return null;
}
function removeFromRound(state, hash) {
  const r = state.round;
  r.queue = r.queue.filter(h => h !== hash);
  const p = state.players[hash];
  if (p) { p.inRound = false; p.paused = false; p.pauseStartedAt = null; }
  if (r.current === hash) {
    r.current = null; r.alarmAt = null; r.deadlineAt = null;
  }
  if (r.status === 'active' && r.queue.length === 0) {
    r.status = 'waiting'; r.endedAt = null;
  }
}


function roundDurationMs(state, now) {
  const r = state.round;
  if (!r.startedAt) return 0;
  return Math.max(0, (r.endedAt || now) - r.startedAt);
}
function recordRoundDuration(state, now, hashes) {
  const dur = roundDurationMs(state, now);
  for (const h of hashes || state.round.queue) {
    const p = state.players[h]; if (!p) continue;
    p.lastRoundMs = dur; p.totalRoundMs = (p.totalRoundMs || 0) + dur;
    if (dur > (p.longestRoundMs || 0)) p.longestRoundMs = dur;
    if (state.round.mode === 'ausscheiden') {
      if (dur > (p.longestRoundMsAusscheiden || 0))
        p.longestRoundMsAusscheiden = dur;
    } else if (dur > (p.longestRoundMsAlle || 0))
      p.longestRoundMsAlle = dur;
  }
  return dur;
}

// Zeitbasierte Uebergaenge, bei jeder Anfrage faul geprueft:
// 12-h-Pausenkicks und Deadline-Timeout (Handy aus = Fail).
function processTime(state, now, cfg) {
  let dirty = false;
  const r = state.round;
  for (const hash of [...r.queue]) {
    const p = state.players[hash];
    if (p && p.paused && p.pauseStartedAt !== null &&
        now - p.pauseStartedAt >= PAUSE_KICK_MS) {
      const wasCurrent = r.current === hash;
      removeFromRound(state, hash);
      p.kicks++;
      dirty = true;
      systemMsg(state, 'kicked_pause', p.name,
        p.name + ' wurde nach 12 Stunden Pause aus der Runde ' +
        'geworfen.', now);
      if (p.kicks >= KICKS_FOR_BAN) {
        p.banUntil = now + BAN_MS;
        p.kicks = 0;
        systemMsg(state, 'banned', p.name,
          p.name + ' ist für 48 Stunden gesperrt (2 Kicks).', now);
      }
      touch(state, 'kicked_pause', now);
      if (wasCurrent && r.status === 'active') {
        const nxt = firstEligible(state, now);
        if (nxt) assignTurn(state, nxt, now, cfg);
      }
    }
  }
  if (r.status === 'active' && r.current && r.deadlineAt !== null &&
      now > r.deadlineAt) {
    const failerHash = r.current;
    const failer = state.players[failerHash];
    if (failer) failer.fails++;
    const failerInfo = {
      publicId: failerHash.slice(0, 12),
      name: failer ? failer.name : '?',
      at: r.deadlineAt, reason: 'timeout',
    };
    if (r.mode === 'ausscheiden') {
      // Einzel-Ausscheiden: nur der Versager fliegt raus,
      // alle anderen sehen seinen Namen, Runde laeuft weiter.
      if (failer) failer.eliminations = (failer.eliminations || 0) + 1;
      const survivedMs = failer && failer.roundJoinedAt
        ? Math.max(0, r.deadlineAt - failer.roundJoinedAt) : roundDurationMs(state, now);
      r.eliminations = r.eliminations || [];
      r.eliminations.push({ ...failerInfo, survivedMs,
        remaining: r.queue.length - 1 });
      r.lastElimination = r.eliminations[r.eliminations.length - 1];
      systemMsg(state, 'eliminated', failerInfo.name,
        '☠ ' + failerInfo.name + ' ist ausgeschieden! ' +
        'Nicht gedrückt. Noch ' + (r.queue.length - 1) +
        ' Spieler übrig.', now);
      removeFromRound(state, failerHash);
      touch(state, 'eliminated', now);
      dirty = true;
      if (r.queue.length <= 1) {
        r.status = 'over'; r.endedAt = now; r.failer = failerInfo;
        const winHash = r.queue[0] || null;
        if (winHash && state.players[winHash]) {
          state.players[winHash].wins = (state.players[winHash].wins || 0) + 1;
          r.winner = { publicId: winHash.slice(0, 12),
            name: state.players[winHash].name };
          systemMsg(state, 'winner', r.winner.name,
            '🏆 ' + r.winner.name + ' hat überlebt und gewinnt die Runde!', now);
        }
        const dur = recordRoundDuration(state, now,
          [...r.queue, failerHash]);
        state.lastRound = { roundId: r.id, mode: r.mode,
          failer: failerInfo, winner: r.winner, presses: r.presses,
          playerCount: r.queue.length + r.eliminations.length,
          eliminations: r.eliminations, durationMs: dur,
          startedAt: r.startedAt, endedAt: now };
        r.current = null; r.alarmAt = null; r.deadlineAt = null;
      } else {
        const nxt = firstEligible(state, now);
        if (nxt) assignTurn(state, nxt, now, cfg);
      }
    } else {
      r.status = 'over';
      r.endedAt = now;
      r.failer = failerInfo;
      const dur = recordRoundDuration(state, now);
      state.lastRound = {
        roundId: r.id, mode: r.mode || 'alle', failer: r.failer,
        presses: r.presses, playerCount: r.queue.length,
        durationMs: dur, startedAt: r.startedAt, endedAt: now,
      };
      systemMsg(state, 'fail_timeout', r.failer.name,
        r.failer.name + ' hat nicht gedrückt. Alle sind tot. ' +
        'Runde vorbei.', now);
      r.current = null; r.alarmAt = null; r.deadlineAt = null;
      touch(state, 'fail_timeout', now);
      dirty = true;
    }
  }
  return dirty;
}

// ---------- Oeffentliche Sicht ----------
function publicPlayer(state, hash, now, position) {
  const p = state.players[hash];
  return {
    publicId: hash.slice(0, 12),
    name: p.name,
    position,
    online: now - p.lastSeenAt <= ONLINE_MS,
    lastSeenAt: p.lastSeenAt,
    paused: p.paused,
    pauseStartedAt: p.paused ? p.pauseStartedAt : null,
    isCurrent: state.round.current === hash,
    presses: p.presses,
    roundPresses: p.roundPresses,
    fails: p.fails, eliminations: p.eliminations || 0,
    wins: p.wins || 0,
    longestRoundMs: p.longestRoundMs || 0,
    lastRoundMs: p.lastRoundMs || 0,
    totalRoundMs: p.totalRoundMs || 0,
    roundDurationMs: roundDurationMs(state, now),
  };
}
function highscores(state) {
  const all = Object.entries(state.players).map(([hash, p]) => ({
    publicId: hash.slice(0, 12), name: p.name,
    presses: p.presses, fails: p.fails, kicks: p.kicks,
    pressesAlle: p.pressesAlle || 0,
    pressesAusscheiden: p.pressesAusscheiden || 0,
    eliminations: p.eliminations || 0, wins: p.wins || 0,
    longestRoundMs: p.longestRoundMs || 0,
    longestRoundMsAlle: p.longestRoundMsAlle || 0,
    longestRoundMsAusscheiden: p.longestRoundMsAusscheiden || 0,
    lastRoundMs: p.lastRoundMs || 0,
    totalRoundMs: p.totalRoundMs || 0,
    roundDurationMs: p.longestRoundMs || 0,
  }));
  // Alle 3 Listen Top 10, jeweils mit Rundendauer.
  const mode1 = [...all].filter(p => p.pressesAlle > 0)
    .sort((a, b) => b.pressesAlle - a.pressesAlle || a.fails - b.fails)
    .slice(0, 10)
    .map(p => ({ ...p, presses: p.pressesAlle,
      roundDurationMs: p.longestRoundMsAlle,
      longestRoundMs: p.longestRoundMsAlle }));
  const murders = [...all].filter(p => p.fails > 0)
    .sort((a, b) => b.fails - a.fails || b.presses - a.presses)
    .slice(0, 10);
  const mode2 = [...all].filter(p => p.pressesAusscheiden > 0)
    .sort((a, b) => b.pressesAusscheiden - a.pressesAusscheiden ||
      a.fails - b.fails)
    .slice(0, 10)
    .map(p => ({ ...p, presses: p.pressesAusscheiden,
      roundDurationMs: p.longestRoundMsAusscheiden,
      longestRoundMs: p.longestRoundMsAusscheiden }));
  return { presses: mode1, highscoreMode1: mode1,
    murders, highscoreMode2: mode2,
    pressesAusscheiden: mode2 };
}
function publicState(state, now, youHash) {
  const r = state.round;
  const queue = r.queue.map((h, i) => publicPlayer(state, h, now, i + 1));
  const current = r.current
    ? publicPlayer(state, r.current, now, r.queue.indexOf(r.current) + 1)
    : null;
  let you = null;
  if (youHash && state.players[youHash]) {
    const p = state.players[youHash];
    you = {
      publicId: youHash.slice(0, 12), name: p.name,
      inRound: p.inRound && r.status === 'active',
      position: r.queue.indexOf(youHash) + 1 || null,
      isCurrent: r.current === youHash,
      paused: p.paused,
      pauseStartedAt: p.paused ? p.pauseStartedAt : null,
      pauseUsedToday: p.pauseDay === berlinDayKey(now),
      presses: p.presses, roundPresses: p.roundPresses,
      fails: p.fails, kicks: p.kicks,
      eliminations: p.eliminations || 0, wins: p.wins || 0,
      longestRoundMs: p.longestRoundMs || 0,
      lastRoundMs: p.lastRoundMs || 0,
      banUntil: p.banUntil > now ? p.banUntil : null,
    };
  }
  return {
    ok: true,
    serverNow: now,
    seq: state.seq,
    lastEvent: state.lastEvent,
    anomalies: (state.anomalies||[]).length,
    lastAnomalies: (state.anomalies||[]).slice(-5).map(a=>({kind:a.kind,at:a.at})),
    round: {
      id: r.id, status: r.status,
      startedAt: r.startedAt, endedAt: r.endedAt,
      playerCount: r.queue.length,
      maxPlayers: MAX_PLAYERS,
      onlineCount: queue.filter(p => p.online).length,
      presses: r.presses,
      turnSeq: r.turnSeq,
      current,
      alarmAt: r.alarmAt, deadlineAt: r.deadlineAt,
      alarmActive: r.alarmAt !== null && now >= r.alarmAt &&
        r.status === 'active',
      queue,
      failer: r.failer, mode: r.mode || 'alle',
      durationMs: roundDurationMs(state, now),
      eliminations: r.eliminations || [],
      lastElimination: r.lastElimination || null,
      winner: r.winner || null,
    },
    lastRound: state.lastRound,
    chat: state.chat.slice(-100),
    chatSeq: state.chatSeq,
    highscores: highscores(state),
    you,
  };
}
function notice(state, now) {
  const r = state.round;
  return {
    seq: state.seq,
    event: state.lastEvent ? state.lastEvent.type : null,
    serverNow: now, roundId: r.id, status: r.status,
    currentPublicId: r.current ? r.current.slice(0, 12) : null,
    alarmAt: r.alarmAt, deadlineAt: r.deadlineAt,
  };
}

// ---------- Handler ----------
async function handle(request, env) {
  const url = new URL(request.url);
  const now = Date.now();
  const cfg = config(env);
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-max-age': '86400',
      },
    });
  }
  if (url.pathname === '/health') {
    if (request.method !== 'GET') return bad('Methode', 'method', 405);
    return json({ ok: true, serverNow: now });
  }
  const kv = env && env.BUTTON;
  if (!kv) return bad('KV-Binding BUTTON fehlt', 'no_kv', 503);
  const ip = request.headers.get('cf-connecting-ip') || '';
  if (rateLimited(request.method, ip, now))
    return bad('zu viele Anfragen', 'rate_limit', 429);

  // Body (nur POST) mit Groessenlimit lesen.
  let body = {};
  if (request.method === 'POST') {
    const raw = await request.text();
    if (raw.length > MAX_BODY)
      return bad('Anfrage zu groß', 'too_large', 413);
    if (raw.trim()) {
      try { body = JSON.parse(raw); }
      catch { return bad('kein gültiges JSON', 'bad_json', 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return bad('JSON-Objekt erwartet', 'bad_json', 400);
    }
  }

  // Zustand laden (defekt -> nicht ueberschreiben).
  let state;
  const stored = await kv.get(KV_KEY, { cacheTtl: 30 });
  if (stored === null || stored === undefined) {
    state = freshState();
  } else {
    try { state = JSON.parse(stored); }
    catch { return bad('Spielstand defekt', 'state_corrupt', 503); }
    if (!state || state.version !== 1 || !state.round ||
        !state.players || !Array.isArray(state.chat))
      return bad('Spielstand defekt', 'state_corrupt', 503);
  }
  let dirty = processTime(state, now, cfg);
  const save = async () => {
    if (dirty) await kv.put(KV_KEY, JSON.stringify(state));
  };

  // Identitaet aus Body (POST) oder Query (GET /state).
  const rawId = request.method === 'POST'
    ? body.id : url.searchParams.get('id');
  const id = rawId === null || rawId === undefined ? '' : normId(rawId);
  if (rawId !== null && rawId !== undefined && rawId !== '' && !id)
    return bad('id ungültig (Spiele-ID XXXX-XXXX)', 'bad_id', 400);
  const hash = id ? await hashId(id) : '';
  const rawName = request.method === 'POST' ? body.name : null;
  const name = rawName === null || rawName === undefined
    ? '' : normName(rawName);
  if (rawName !== null && rawName !== undefined && rawName !== '' && !name)
    return bad('name ungültig (1-24 Zeichen)', 'bad_name', 400);

  // Lebenszeichen + Namenspflege (Schreiben gedrosselt).
  const heartbeat = () => {
    if (!hash) return;
    let p = state.players[hash];
    if (!p) return; // Registrierung nur ueber /join
    if (name && p.name !== name) { p.name = name; dirty = true; }
    if (now - p.lastSeenAt >= HEARTBEAT_WRITE_MS) dirty = true;
    p.lastSeenAt = now;
  };
  const requirePlayer = () => {
    if (!hash) return bad('id fehlt', 'bad_id', 400);
    if (!state.players[hash])
      return bad('nicht dabei – erst /join', 'not_joined', 409);
    return null;
  };
  const banned = () => {
    const p = state.players[hash];
    return p && p.banUntil > now
      ? bad('gesperrt', 'banned', 403, { banUntil: p.banUntil })
      : null;
  };

  try {
    if (request.method === 'GET' && url.pathname === '/state') {
      heartbeat();
      const since = Number(url.searchParams.get('since'));
      await save();
      if (Number.isFinite(since) && since === state.seq && !hash)
        return json({ ok: true, unchanged: true, seq: state.seq,
          serverNow: now });
      return json(publicState(state, now, hash));
    }
    if (request.method === 'GET' && url.pathname === '/highscores') {
      await save();
      return json({ ok: true, serverNow: now, seq: state.seq,
        highscores: highscores(state), lastRound: state.lastRound });
    }
    if (request.method === 'GET' && url.pathname === '/chat') {
      const sinceSeq = Number(url.searchParams.get('sinceSeq')) || 0;
      await save();
      return json({ ok: true, serverNow: now, chatSeq: state.chatSeq,
        chat: state.chat.filter(m => m.seq > sinceSeq) });
    }
    if (request.method !== 'POST')
      return bad('nicht gefunden', 'not_found', 404);

    if (url.pathname === '/poll') {
      if (!hash) return bad('id fehlt', 'bad_id', 400);
      heartbeat();
      await save();
      return json(publicState(state, now, hash));
    }

    if (url.pathname === '/join') {
      if (!hash) return bad('id fehlt', 'bad_id', 400);
      if (!name) return bad('name fehlt (1-24 Zeichen)', 'bad_name', 400);
      let p = state.players[hash];
      if (!p) { p = newPlayer(name, now); state.players[hash] = p; }
      p.name = name; p.lastSeenAt = now;
      const ban = banned();
      if (ban) { await save(); return ban; }
      const r = state.round;
      if (r.status === 'active' && p.inRound &&
          r.queue.includes(hash)) {
        dirty = true;
        await save();
        return json(Object.assign(publicState(state, now, hash),
          { already: true, notice: notice(state, now) }));
      }
      if (r.status !== 'active') {
        // Neue Runde: Starter ist dabei und als Erster dran.
        for (const q of Object.values(state.players)) {
          q.inRound = false; q.roundPresses = 0;
          q.paused = false; q.pauseStartedAt = null;
        }
        state.round = {
          id: r.id + 1, status: 'active', startedAt: now,
          endedAt: null, queue: [], current: null,
          turnSeq: 0, alarmAt: null, deadlineAt: null,
          presses: 0, failer: null,
          mode: body && body.mode === 'ausscheiden' ? 'ausscheiden' : 'alle',
          eliminations: [], lastElimination: null, winner: null,
        };
        state.lastPress = null;
        systemMsg(state, 'round_started', name,
          'Neue Runde gestartet von ' + name + ' (Modus: ' +
          (state.round.mode === 'ausscheiden' ? 'Ausscheiden' : 'Alle sterben') + ').', now);
        touch(state, 'round_started', now);
      }
      if (state.round.queue.length >= MAX_PLAYERS) {
        await save();
        return bad('Runde voll (256 Spieler)', 'full', 409);
      }
      p.inRound = true; p.roundPresses = 0; p.roundJoinedAt = now;
      p.paused = false; p.pauseStartedAt = null;
      state.round.queue.push(hash); // neue ans Ende
      systemMsg(state, 'joined', name,
        name + ' ist dabei (' + state.round.queue.length +
        ' Spieler).', now);
      touch(state, 'joined', now);
      if (!state.round.current) {
        const first = firstEligible(state, now);
        if (first) assignTurn(state, first, now, cfg);
      }
      dirty = true;
      await save();
      return json(Object.assign(publicState(state, now, hash),
        { notice: notice(state, now) }));
    }

    if (url.pathname === '/press') {
      const err = requirePlayer(); if (err) return err;
      heartbeat();
      const ban = banned(); if (ban) { await save(); return ban; }
      const r = state.round;
      const turnSeq = Number(body.turnSeq);
      // Idempotenz: Wiederholung desselben erfolgreichen Drucks.
      if (state.lastPress && turnSeq === state.lastPress.turnSeq &&
          state.lastPress.hash === hash) {
        await save();
        return json(Object.assign(publicState(state, now, hash),
          { already: true, pressed: true,
            notice: notice(state, now) }));
      }
      if (r.status !== 'active') {
        await save();
        return bad('keine laufende Runde', 'round_over', 409,
          { failer: r.failer, lastRound: state.lastRound });
      }
      if (r.current !== hash) {
        await save();
        return bad('du bist nicht dran', 'not_current', 409,
          { turnSeq: r.turnSeq });
      }
      if (!Number.isInteger(turnSeq) || turnSeq !== r.turnSeq) {
        await save();
        return bad('turnSeq veraltet', 'stale_turn', 409,
          { turnSeq: r.turnSeq });
      }
      if (now < r.alarmAt) {
        await save();
        return bad('Alarm noch nicht da', 'too_early', 409,
          { alarmAt: r.alarmAt, serverNow: now });
      }
      // now > deadlineAt wurde in processTime schon als Fail
      // verbucht (Runde vorbei), hier also im Fenster.
      const p = state.players[hash];
      p.presses++; p.roundPresses++; r.presses++;
      if (r.mode === 'ausscheiden')
        p.pressesAusscheiden = (p.pressesAusscheiden || 0) + 1;
      else p.pressesAlle = (p.pressesAlle || 0) + 1;
      state.lastPress = { turnSeq, hash, at: now };
      systemMsg(state, 'press', p.name,
        p.name + ' hat gedrückt. Alle leben.', now);
      touch(state, 'press', now);
      const nxt = nextEligible(state, hash, now);
      if (nxt) assignTurn(state, nxt, now, cfg);
      else { r.current = null; r.alarmAt = null; r.deadlineAt = null; }
      dirty = true;
      await save();
      return json(Object.assign(publicState(state, now, hash),
        { pressed: true, notice: notice(state, now) }));
    }

    if (url.pathname === '/report') {
      // Auffaelligkeit Server vs Handy/MQTT melden.
      // Replay-Schutz: gleiche eventId zaehlt nur einmal.
      // Nichts wird still ueberschrieben, nur protokolliert.
      const eventId = String(body.eventId || '').slice(0, 80);
      const kind = String(body.kind || 'mismatch').slice(0, 40);
      if (!eventId) return bad('eventId fehlt', 'bad_event', 400);
      if (!Array.isArray(state.anomalies)) state.anomalies = [];
      if (!Array.isArray(state.seenReports)) state.seenReports = [];
      if (state.seenReports.includes(eventId)) {
        await save();
        return json({ ok: true, duplicate: true,
          anomalies: state.anomalies.length });
      }
      state.seenReports.push(eventId);
      if (state.seenReports.length > 200)
        state.seenReports = state.seenReports.slice(-200);
      const detail = String(body.detail || '').slice(0, 200);
      state.anomalies.push({ eventId, kind, detail,
        by: hash ? hash.slice(0, 12) : null, at: now });
      if (state.anomalies.length > 50)
        state.anomalies = state.anomalies.slice(-50);
      dirty = true;
      await save();
      return json({ ok: true, duplicate: false,
        anomalies: state.anomalies.length });
    }

    if (url.pathname === '/pause') {
      const err = requirePlayer(); if (err) return err;
      heartbeat();
      const ban = banned(); if (ban) { await save(); return ban; }
      const r = state.round;
      const p = state.players[hash];
      if (r.status !== 'active' || !p.inRound ||
          !r.queue.includes(hash)) {
        await save();
        return bad('nicht in der Runde', 'not_in_round', 409);
      }
      if (p.paused) {
        await save();
        return json(Object.assign(publicState(state, now, hash),
          { already: true }));
      }
      if (p.pauseDay === berlinDayKey(now)) {
        await save();
        return bad('Pause heute schon benutzt (1x pro Tag)',
          'pause_used', 409);
      }
      if (r.current === hash && r.alarmAt !== null && now >= r.alarmAt) {
        await save();
        return bad('Alarm läuft – Pause nicht möglich',
          'alarm_active', 409);
      }
      p.paused = true; p.pauseStartedAt = now;
      p.pauseDay = berlinDayKey(now);
      systemMsg(state, 'paused', p.name, p.name + ' pausiert.', now);
      touch(state, 'paused', now);
      if (r.current === hash) {
        const nxt = nextEligible(state, hash, now);
        if (nxt && nxt !== hash) assignTurn(state, nxt, now, cfg);
        else { r.current = null; r.alarmAt = null; r.deadlineAt = null; }
      }
      dirty = true;
      await save();
      return json(Object.assign(publicState(state, now, hash),
        { notice: notice(state, now) }));
    }

    if (url.pathname === '/resume') {
      const err = requirePlayer(); if (err) return err;
      heartbeat();
      const p = state.players[hash];
      if (!p.paused) {
        await save();
        return json(Object.assign(publicState(state, now, hash),
          { already: true }));
      }
      p.paused = false; p.pauseStartedAt = null;
      systemMsg(state, 'resumed', p.name,
        p.name + ' ist wieder da.', now);
      touch(state, 'resumed', now);
      if (state.round.status === 'active' && !state.round.current) {
        const first = firstEligible(state, now);
        if (first) assignTurn(state, first, now, cfg);
      }
      dirty = true;
      await save();
      return json(Object.assign(publicState(state, now, hash),
        { notice: notice(state, now) }));
    }

    if (url.pathname === '/chat') {
      const err = requirePlayer(); if (err) return err;
      heartbeat();
      const ban = banned(); if (ban) { await save(); return ban; }
      const p = state.players[hash];
      if (state.round.status !== 'active' || !p.inRound ||
          !state.round.queue.includes(hash)) {
        await save();
        return bad('Chat nur in der laufenden Runde',
          'not_in_round', 409);
      }
      const text = normText(body.text);
      if (!text) {
        await save();
        return bad('text ungültig (1-280 Zeichen)', 'bad_text', 400);
      }
      if (now - p.lastChatAt < 2000) {
        await save();
        return bad('zu schnell – kurz warten', 'chat_rate', 429);
      }
      p.lastChatAt = now;
      state.chatSeq++;
      const msg = {
        seq: state.chatSeq, system: false, code: null,
        publicId: hash.slice(0, 12), name: p.name, text, at: now,
      };
      state.chat.push(msg);
      if (state.chat.length > CHAT_KEEP)
        state.chat = state.chat.slice(-CHAT_KEEP);
      touch(state, 'chat', now);
      dirty = true;
      await save();
      return json({ ok: true, serverNow: now, seq: state.seq,
        chatSeq: state.chatSeq, message: msg,
        notice: notice(state, now) });
    }

    return bad('nicht gefunden', 'not_found', 404);
  } catch (e) {
    // KV-Fehler/Limit: ehrlich 503, Client pollt spaeter erneut.
    return bad('Server/KV nicht erreichbar', 'kv_error', 503);
  }
}

export default {
  fetch(request, env) {
    return handle(request, env);
  },
};
