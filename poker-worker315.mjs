// PokerPalast Server-Schutz 3.23: Highscores + Multiplayer-
// Pruefung/Zaehlung auf dem Server, parallel zu Handy/MQTT.
// MQTT/Handy bleibt Fallback: Der Server ist eine zusaetzliche
// Pruefung, nie die alleinige Abhaengigkeit. Bei Ausfall oder
// Widerspruch (flagged) behaelt das Handy seinen lokalen Stand,
// ehrliche Spieler verlieren nichts. Spielgeld, kein Echtgeld.
// Cloudflare Worker + KV-Binding POKER, Muster wie
// scanlegends-schutz/autosave-worker.
// Worker-Name: pokerpalast-schutz
// URL: https://pokerpalast-schutz.steffenruediger68.workers.dev
//
// Vertrag (App wird exakt dagegen gebaut):
//   GET  /health -> {ok:true, service:'pokerpalast-schutz',
//                    version:'3.23', kv:bool}
//   POST /sync   JSON {id:'XXXX-XXXX', idHash:64hex, name,
//     area:'online'|'computer', geld,bank,debt,xp,hands,wins,
//     ts, msgId, save?:string<=200000}
//     -> {ok:true, stored:bool, duplicate?:bool,
//         flagged?:bool, anomalies?:[types],
//         server:{geld,bank,debt,xp,vermoegen,ts}}
//     vermoegen = geld + bank - debt (Kredit allein macht
//     niemanden reicher). Replay (msgId unter den letzten 30
//     im Record): duplicate:true, stored:false, kein Write.
//     Unplausibler Sprung gegenueber dem gespeicherten Stand:
//     NICHT ueberschreiben, flagged:true, Auffaelligkeit
//     protokollieren, alten Serverstand zurueckgeben.
//     Erster Sync wird gespeichert (ehrliche Altspieler),
//     bei vermoegen>200.000 zusaetzlich als
//     'erster-sync-hoch' protokolliert (stored:true,
//     flagged:true, server = neuer Stand).
//   GET  /player?id=&area=&idHash=
//     -> nur bei Hash-Treffer {ok:true, player:{...inkl. save}}
//        sonst 404 (kein Record) / 403 (Hash falsch), ohne Daten
//   GET  /topten?area=online
//     -> {ok:true, area, rows:[max. 10, vermoegen desc]}
//        (kein idHash/save in rows)
//   POST /hand   JSON {handId,tableId,hostId,area,pot,ts,
//     msgId, players:[{id,delta,xpDelta}]}
//     -> {ok:true, stored, duplicate?, flagged?, anomalies?}
//     2..6 Spieler, Summe delta muss 0 sein (Geld-Erhaltung),
//     |delta|<=pot+10000, pot<=1.000.000, xpDelta 0..150,
//     sonst flagged + protokolliert, nicht als gueltig gezaehlt.
//     Replay handId -> duplicate (KV hand:<handId>, TTL 7 Tage,
//     nur gueltige Haende werden geschrieben).
//   POST /referral/create {id,idHash,codeHash,deviceHash,msgId,ts}
//     -> {ok:true, stored} Code-Hash an die eigene Spiele-ID
//        binden (Player-Record muss existieren, idHash muss
//        passen). Nur der Hash, nie der Code selbst.
//   POST /referral/claim {codeHash,inviterId,newId,newIdHash,
//     guest,deviceHash,msgId,ts}
//     -> {ok:true, friendGeld:100, inviterGeld:300} einmalig:
//        Code frei, neuer Spieler, kein Gast, nicht selbst,
//        nicht gleiches Geraet, Geraet/Spieler noch nie geworben.
//        Ablehnung {ok:false, reason} ohne Gutschrift.
//        Replay gleicher Spieler+Code vor Ack: friendGeld 100
//        erneut (App gutschreibt lokal nur einmal), danach 0.
//   GET  /referral/status?id=&idHash=
//     -> {ok:true, credits:[{creditId,amount:300,at}]} offene
//        Werbe-Gutschriften fuer den Werber (idHash-geprueft).
//   POST /referral/ack {id,idHash,creditIds?,codeHash?,msgId,ts}
//     -> {ok:true} Gutschriften als angewendet markieren bzw.
//        Freund-Gutschrift bestaetigen.
//   POST /table-host {tableId,oldHostId,newHostId,newHostName,
//     epoch,order:[Spiele-IDs in Beitrittsreihenfolge],reason,
//     ts,msgId} -> {ok:true,stored,hostId,hostName,epoch,
//     duplicate?,anomaly?} Host-Uebergabe-Kette (3.19): genau
//     ein Host je Tisch/Epoche, hoehere Epoche gewinnt, doppelte
//     Claims gleicher Epoche entscheidet die Beitrittsreihe
//     (fruehester Mensch), Widerspruch wird als Auffaelligkeit
//     protokolliert, nie still ueberschrieben. Handy/MQTT
//     laeuft parallel, Server-Ausfall blockiert nichts.
//   GET  /table-host?tableId= -> {ok:true,hostId,hostName,
//     epoch,order,updated} oder 404.
//   GET  /anomalies -> {ok:true, count, recent:[letzte 20,
//     neueste zuerst, ohne volle ID]}
// Fehler: {ok:false, error} mit 400/403/404/405/413/429/503.
// Kein Logging von IDs/Payload (gar kein Logging-Aufruf).
//
// KV-Keys (Free-Rahmen 1.000 Writes/Tag konto-weit, sparsam):
//   player:<area>:<id>  Record {id,name,area,geld,bank,debt,
//     xp,vermoegen,hands,wins,ts,idHash,save,msgIds[<=30]}
//     Write nur, wenn Werte/save/ts sich aendern.
//   topten:<area>  Index-Liste max. 50 {id,name,vermoegen,
//     geld,bank,debt,xp,ts}; Write nur bei Eintrag-Aenderung.
//   anomalies:latest  Liste max. 100 {ts,type,area,
//     idMaskiert,detail}; Write nur bei Auffaelligkeit
//     (alle Typen eines Vorgangs in einem Write).
//   hand:<handId>  nur gueltige Haende, expirationTtl 7 Tage.
//   referral-code:<codeHash> {inviterId,deviceHash,createdAt,
//     redeemedBy,redeemedAt,creditId,friendAck} ein Write bei
//     Create, einer bei Claim.
//   referral-by:<newId> / referral-device:<deviceHash>:
//     einmal geworben pro Spieler/Geraet (je ein Write/Claim).
//   table-host:<tableId> {hostId,hostName,epoch,order,
//     oldHostId,reason,updated,msgIds} TTL 1 Tag, ein Write je
//     Uebergabe (nicht je Aktion).
//   referral-credit:<inviterId> Liste max. 100 {creditId,
//     amount:300,at,applied} (ein Write/Claim, einer/Ack).
//   stats  {handsChecked, updated}: Zaehler wird im Isolate
//     gesammelt und erst alle 20 gueltigen Haende geschrieben
//     (1 Write statt 20; Naeherungswert, Isolate-Neustart kann
//     <20 Zaehler verlieren - dafuer kein Extra-Write pro Hand).
//
// Ehrliche Grenzen:
// - idHash ist wie ein Passwort: Wer ihn kennt, kann den
//   eigenen Record lesen/ueberschreiben. Sync mit anderem
//   idHash als gespeichert wird mit 403 abgelehnt (Schutz
//   gegen Fremd-Ueberschreiben per bekannter Spiele-ID);
//   ehrliche App leitet den Hash stabil aus der ID ab.
// - Freund einladen (3.17, Deckel 3.22): 300 Geld Werber /
//   100 Geld Freund, hoechstens 10 geworbene Freunde je Werber
//   (max. 3.000 Geld), danach Claim-Ablehnung 'referral-cap',
//   einmaliger Code (nur Hash auf dem Server), Gast/Selbst/
//   gleiches Geraet zaehlt nie, Werbe-Gutschrift ist legitime
//   Vermoegensaenderung in der Sprung-Erlaubnis. Parallel
//   laeuft der Handy/MQTT-Weg; wer zuerst bestaetigt, zaehlt,
//   der andere Weg sieht "schon eingeloest".
// - Computer-Bonus (3.15; 3.23 wieder 300/Tag): Gegen den
//   Computer gibt es jeden Tag 300 Geld, aber nur fuer heute
//   und gestern (48-Stunden-Regel, max. 600 Geld pro
//   Gutschrift, aeltere Tage verfallen). Im Computer-Bereich
//   zaehlt der Bonus als legitime Vermoegensaenderung zur
//   Sprung-Erlaubnis, keine Auffaelligkeit.
// - Keine Computer-Bank (3.23): Die Bank ist nur noch
//   online. Computer-Syncs speichern bank immer als 0. Die
//   einmalige Auszahlung des alten Computer-Bankguthabens
//   aufs Computer-Geld aendert das Vermoegen nicht (geld+bank
//   wird zu geld), Zinsen bis zur Auszahlung deckt die
//   Zins-Erlaubnis auf den gespeicherten alten Bankstand -
//   keine Auffaelligkeit.
// - Erster Sync wird vertraut (Altspieler-Bestand), nur
//   protokolliert. Danach deckelt die Sprung-Regel das
//   Wachstum: vermoegen max. 20.000 + 20.000/Tag seit
//   letztem Sync PLUS ehrliche gestaffelte Bankzinsen
//   (3.22: erste 500 Geld 2 %/Tag, darueber 1 %/Tag, taeglich
//   neu gestaffelt auf den gespeicherten Bankstand), xp max.
//   5.000 + 5.000/Tag. Ehrliche Zinsen sind keine
//   Auffaelligkeit; Millionen-Spruenge darueber hinaus schon.
// - Haende meldet der Host selbst; geprueft werden nur
//   Erhaltung/Plausibilitaet/Replay, nicht das Spiel selbst.
// - KV ist eventually consistent (bis ca. 60 s Verzoegerung
//   an anderen Standorten); darum cacheTtl:30 beim Lesen und
//   MQTT/Handy als zweiter Weg.
// - Rate-Limit ist Best-Effort pro Worker-Isolate, ohne
//   KV-Schreibzugriffe dafuer.

export const VERSION = '3.23';
const SERVICE = 'pokerpalast-schutz';

const MAX_GELD = 2000000; // geld, bank, debt je
const MAX_XP = 1000000;
const MAX_COUNT = 100000000; // hands, wins (grosszuegig)
const MAX_SAVE = 200000; // Zeichen
const MAX_SYNC_BODY = MAX_SAVE + 16 * 1024;
const MAX_HAND_BODY = 16 * 1024;
const FIRST_SYNC_HIGH = 200000; // vermoegen beim ersten Sync
const JUMP_VERMOEGEN_BASE = 20000;
const JUMP_VERMOEGEN_PER_DAY = 20000;
const JUMP_XP_BASE = 5000;
const JUMP_XP_PER_DAY = 5000;
const MAX_POT = 1000000;
const MAX_DELTA_OVER_POT = 10000;
const MAX_XP_DELTA = 150;
const MAX_MSG_IDS = 30;
const MAX_TOPTEN_INDEX = 50;
const MAX_TOPTEN_ROWS = 10;
const MAX_ANOMALIES = 100;
const HAND_TTL_SECONDS = 7 * 86400;
const STATS_FLUSH_EVERY = 20;
const FUTURE_MS = 24 * 3600 * 1000; // ts max. 1 Tag Zukunft
// Gestaffelte Bankzinsen (Balance 3.22): erste 500 Geld
// 2 %/Tag, alles darueber 1 %/Tag (nur der Teil ueber 500).
// Bestehende Guthaben bleiben, neue Saetze ab jetzt.
const BANK_TIER_LIMIT = 500;
const BANK_RATE_FIRST = 0.02;
const BANK_RATE_REST = 0.01;
// Ehrliche Zinsen auf den gespeicherten Bankstand fuer die
// Zeit seit dem letzten Sync. Gutschrift ist taeglich
// (Europe/Berlin), darum aufgerundete Tage: Ein Sync kurz vor
// Mitternacht und der naechste kurz danach darf eine volle
// Tagesgutschrift enthalten. Gedeckelt, damit lange Pausen
// keine unbegrenzte Erlaubnis geben.
const REFERRAL_INVITER_GELD = 300;
const REFERRAL_FRIEND_GELD = 100;
const REFERRAL_MAX_FRIENDS = 10;
const MAX_REFERRAL_CREDITS = 100;
const COMP_BONUS_PER_DAY = 300;
const COMP_BONUS_MAX_DAYS = 2; // heute + gestern (48h), max. 600
function compBonusAllowance(area, daysElapsed) {
  if (area !== 'computer') return 0;
  let days = Math.ceil(Math.max(0, daysElapsed));
  if (days < 1) days = 1;
  return Math.min(days, COMP_BONUS_MAX_DAYS) * COMP_BONUS_PER_DAY;
}
function bankInterestAllowance(prevBank, daysElapsed) {
  let balance = Number(prevBank);
  if (!Number.isFinite(balance) || balance <= 0) return 0;
  let credits = Math.ceil(Math.max(0, daysElapsed));
  if (credits < 1) credits = 1;
  if (credits > 3660) credits = 3660;
  const start = balance;
  for (let i = 0; i < credits; i++) {
    balance += Math.min(balance, BANK_TIER_LIMIT) * BANK_RATE_FIRST +
      Math.max(0, balance - BANK_TIER_LIMIT) * BANK_RATE_REST;
    if (balance - start > 4000000) return 4000000;
  }
  return Math.round(balance - start);
}

const ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const HASH_RE = /^[0-9a-fA-F]{64}$/;
const TOKEN_RE = /^[A-Za-z0-9._:-]{1,128}$/; // msgId/handId/tableId

// Einfaches Rate-Limit im Speicher (pro Isolate, Fenster
// 60 s) wie autosave-worker. Keine KV-Schreibzugriffe dafuer.
const RATE = { POST: 60, GET: 180 }; // pro IP und Minute
const rateBuckets = new Map(); // "POST:<ip>" -> {start, n}
function rateLimited(method, ip, nowMs) {
  const limit = RATE[method];
  if (!limit || !ip) return false;
  const key = method + ':' + ip;
  let b = rateBuckets.get(key);
  if (!b || nowMs - b.start >= 60000) {
    b = { start: nowMs, n: 0 };
    rateBuckets.set(key, b);
  }
  b.n++;
  if (rateBuckets.size > 10000) {
    for (const [k, v] of rateBuckets)
      if (nowMs - v.start >= 60000) rateBuckets.delete(k);
  }
  return b.n > limit;
}

// handsChecked sparsam: im Isolate sammeln, alle 20 schreiben.
let pendingHands = 0;
async function noteValidHand(kv, nowMs) {
  pendingHands++;
  if (pendingHands < STATS_FLUSH_EVERY) return;
  const n = pendingHands;
  pendingHands = 0;
  try {
    const old = await kvGetJson(kv, 'stats');
    const prev = old && Number.isInteger(old.handsChecked)
      ? old.handsChecked : 0;
    await kv.put('stats', JSON.stringify(
      { handsChecked: prev + n, updated: nowMs }));
  } catch (e) {
    // Zaehler ist Naeherung; Fehler (z. B. KV-Limit) darf
    // eine gueltige Hand nie nachtraeglich scheitern lassen.
  }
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
function bad(error, status) {
  return json({ ok: false, error }, status || 400);
}
function validId(v) {
  return typeof v === 'string' && ID_RE.test(v);
}
function normHash(v) {
  return typeof v === 'string' && HASH_RE.test(v)
    ? v.toLowerCase() : '';
}
function validArea(v) {
  return v === 'online' || v === 'computer';
}
// msgId/handId/tableId: String-Token; Zahlen werden als
// String akzeptiert (App darf z. B. Zeitstempel senden).
function token(v) {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
  return typeof v === 'string' && TOKEN_RE.test(v) ? v : '';
}
function intIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
function validTs(v, nowMs) {
  return Number.isInteger(v) && v > 0 && v <= nowMs + FUTURE_MS;
}
function cleanName(v) {
  if (v === undefined || v === null) return 'Spieler';
  if (typeof v !== 'string') return null; // ungueltig
  const name = v.replace(/[<>&"'\u0000-\u001f]/g, '')
    .trim().slice(0, 24);
  return name || 'Spieler';
}
function maskId(id) {
  return String(id || '').slice(0, 4) + '…';
}
function vermoegenOf(r) {
  return r.geld + r.bank - r.debt;
}
function serverView(rec) {
  return {
    geld: rec.geld, bank: rec.bank, debt: rec.debt,
    xp: rec.xp, vermoegen: vermoegenOf(rec), ts: rec.ts,
  };
}

async function kvGetJson(kv, key) {
  // cacheTtl 30 = kuerzestes erlaubtes KV-Cache-Fenster.
  const raw = await kv.get(key, { cacheTtl: 30 });
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

// Auffaelligkeiten an anomalies:latest anhaengen (max. 100).
// Alle Eintraege eines Vorgangs = genau ein KV-Write.
// Fehler werden geschluckt: Protokoll darf den Vorgang
// (flagged-Antwort bzw. gespeicherten ersten Sync) nicht
// in einen 503 verwandeln.
async function logAnomalies(kv, entries) {
  if (!entries.length) return;
  try {
    const old = await kvGetJson(kv, 'anomalies:latest');
    const list = Array.isArray(old) ? old : [];
    const next = list.concat(entries).slice(-MAX_ANOMALIES);
    await kv.put('anomalies:latest', JSON.stringify(next));
  } catch (e) { /* siehe oben */ }
}
function anomaly(nowMs, type, area, id, detail) {
  return {
    ts: nowMs, type, area, idMaskiert: maskId(id),
    detail: String(detail).slice(0, 240),
  };
}

// topten:<area>-Index pflegen: Eintrag ersetzen/einfuegen,
// vermoegen desc sortieren, max. 50. Write nur, wenn sich
// die Liste wirklich aendert (Spieler ausserhalb der Top 50
// ohne Aenderung kostet keinen Write).
async function updateTopten(kv, area, entry) {
  const key = 'topten:' + area;
  const old = await kvGetJson(kv, key);
  const list = Array.isArray(old) ? old : [];
  const next = list.filter((e) => e && e.id !== entry.id);
  next.push(entry);
  next.sort((a, b) => b.vermoegen - a.vermoegen ||
    b.xp - a.xp || a.ts - b.ts);
  const capped = next.slice(0, MAX_TOPTEN_INDEX);
  if (JSON.stringify(capped) === JSON.stringify(list)) return;
  await kv.put(key, JSON.stringify(capped));
}
function toptenEntry(rec) {
  return {
    id: rec.id, name: rec.name, vermoegen: vermoegenOf(rec),
    geld: rec.geld, bank: rec.bank, debt: rec.debt,
    xp: rec.xp, ts: rec.ts,
  };
}

async function readJsonBody(request, maxBody) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > maxBody) return { error: bad('zu gross', 413) };
  let text;
  try { text = await request.text(); } catch (e) {
    return { error: bad('kein Body') };
  }
  if (text.length > maxBody) return { error: bad('zu gross', 413) };
  let body;
  try { body = JSON.parse(text); } catch (e) {
    return { error: bad('kein JSON') };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { error: bad('kein Objekt') };
  return { body };
}

async function handleSync(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_SYNC_BODY);
  if (error) return error;
  if (!validId(r.id)) return bad('id ungueltig');
  const idHash = normHash(r.idHash);
  if (!idHash) return bad('idHash ungueltig');
  if (!validArea(r.area)) return bad('area ungueltig');
  const name = cleanName(r.name);
  if (name === null) return bad('name ungueltig');
  for (const f of ['geld', 'bank', 'debt'])
    if (!intIn(r[f], 0, MAX_GELD)) return bad(f + ' unplausibel');
  if (!intIn(r.xp, 0, MAX_XP)) return bad('xp unplausibel');
  if (!intIn(r.hands, 0, MAX_COUNT)) return bad('hands unplausibel');
  if (!intIn(r.wins, 0, MAX_COUNT)) return bad('wins unplausibel');
  if (!validTs(r.ts, nowMs)) return bad('ts unplausibel');
  const msgId = token(r.msgId);
  if (!msgId) return bad('msgId ungueltig');
  const hasSave = r.save !== undefined && r.save !== null;
  if (hasSave && typeof r.save !== 'string')
    return bad('save ungueltig');
  if (hasSave && r.save.length > MAX_SAVE)
    return bad('save zu gross', 413);

  const key = 'player:' + r.area + ':' + r.id;
  const prev = await kvGetJson(kv, key);

  if (prev && prev.idHash && prev.idHash !== idHash) {
    // Fremder Hash zur bekannten ID: nichts ueberschreiben,
    // keine Daten herausgeben, Auffaelligkeit protokollieren.
    await logAnomalies(kv, [anomaly(nowMs,
      'idhash-widerspruch', r.area, r.id,
      'Sync mit anderem idHash abgelehnt')]);
    return bad('idHash passt nicht', 403);
  }
  if (prev && Array.isArray(prev.msgIds) &&
      prev.msgIds.includes(msgId)) {
    // Replay: schon gezaehlt, kein Write, Serverstand bleibt.
    return json({
      ok: true, stored: false, duplicate: true,
      server: serverView(prev),
    });
  }
  if (prev && r.ts < prev.ts) {
    // Aelterer Stand (Offline-Retry) dreht nichts zurueck.
    return json({
      ok: true, stored: false, stale: true,
      server: serverView(prev),
    });
  }

  // Keine Computer-Bank seit 3.23: bank wird im Computer-
  // Bereich immer als 0 gespeichert (App sendet schon 0, alte
  // Clients werden ehrlich normalisiert). Die einmalige
  // Auszahlung aendert vermoegen nicht, Zinsen darauf deckt
  // bankInterestAllowance(prev.bank) unten.
  const bank = r.area === 'computer' ? 0 : r.bank;
  const vermoegen = r.geld + bank - r.debt;
  const anomalies = [];
  if (prev) {
    const days = Math.max(0, (r.ts - prev.ts) / 86400000);
    const interestAllow = bankInterestAllowance(prev.bank, days);
    const bonusAllow = compBonusAllowance(r.area, days);
    // Freund einladen (3.17): ehrliche Werbe-Gutschriften
    // (300 Geld je geworbenem Freund) sind legitime Aenderung,
    // keine Auffaelligkeit. Nur Online-Bereich.
    let referralAllow = 0;
    if (r.area === 'online') {
      const credits = await kvGetJson(kv,
        'referral-credit:' + r.id);
      if (Array.isArray(credits))
        referralAllow = Math.min(
          REFERRAL_MAX_FRIENDS * REFERRAL_INVITER_GELD,
          credits.reduce((sum, c) =>
            sum + (c && c.amount === REFERRAL_INVITER_GELD
              ? REFERRAL_INVITER_GELD : 0), 0));
    }
    const allowV = Math.max(JUMP_VERMOEGEN_BASE,
      days * JUMP_VERMOEGEN_PER_DAY + JUMP_VERMOEGEN_BASE) +
      interestAllow + bonusAllow + referralAllow;
    const jumpV = vermoegen - vermoegenOf(prev);
    if (jumpV > allowV)
      anomalies.push(anomaly(nowMs, 'vermoegen-sprung',
        r.area, r.id, 'vermoegen ' + vermoegenOf(prev) +
        '->' + vermoegen + ', erlaubt +' + Math.floor(allowV) +
        ' (davon Zinsen +' + interestAllow +
        ', Computer-Bonus +' + bonusAllow + ')'));
    const allowX = Math.max(JUMP_XP_BASE,
      days * JUMP_XP_PER_DAY + JUMP_XP_BASE);
    const jumpX = r.xp - prev.xp;
    if (jumpX > allowX)
      anomalies.push(anomaly(nowMs, 'xp-sprung', r.area, r.id,
        'xp ' + prev.xp + '->' + r.xp +
        ', erlaubt +' + Math.floor(allowX)));
    if (anomalies.length) {
      // Nicht ueberschreiben; Handy behaelt lokal, Server
      // gibt den alten (vertrauten) Stand zurueck.
      await logAnomalies(kv, anomalies);
      return json({
        ok: true, stored: false, flagged: true,
        anomalies: anomalies.map((a) => a.type),
        server: serverView(prev),
      });
    }
  } else if (vermoegen > FIRST_SYNC_HIGH) {
    // Ehrliche Altspieler koennen viel haben: speichern,
    // aber als 'erster-sync-hoch' protokollieren.
    anomalies.push(anomaly(nowMs, 'erster-sync-hoch',
      r.area, r.id, 'erster Sync vermoegen ' + vermoegen));
  }

  const rec = {
    id: r.id, name, area: r.area,
    geld: r.geld, bank, debt: r.debt, xp: r.xp,
    vermoegen, hands: r.hands, wins: r.wins, ts: r.ts,
    idHash,
    // save weggelassen = alten Save behalten (Stats-Sync
    // ohne Spielstand loescht nichts).
    save: hasSave ? r.save : (prev ? prev.save || null : null),
    msgIds: (prev && Array.isArray(prev.msgIds)
      ? prev.msgIds : []).concat(msgId).slice(-MAX_MSG_IDS),
  };

  const unchanged = prev &&
    prev.name === rec.name && prev.geld === rec.geld &&
    prev.bank === rec.bank && prev.debt === rec.debt &&
    prev.xp === rec.xp && prev.hands === rec.hands &&
    prev.wins === rec.wins && prev.ts === rec.ts &&
    (prev.save || null) === rec.save &&
    (prev.idHash || idHash) === idHash;
  if (unchanged) {
    // Kein Player-Write. msgId wird bewusst nicht nachgetragen
    // (sonst waere jeder Retry ein Write); ein Replay dieses
    // msgId ist wieder nur "unveraendert". Topten-Index wird
    // trotzdem geprueft (1 Read, Write nur bei Abweichung),
    // damit ein frueherer Teil-Fehler sich selbst heilt.
    await updateTopten(kv, r.area, toptenEntry(prev));
    return json({ ok: true, stored: false, server: serverView(prev) });
  }

  // Erst Topten, dann Player: Scheitert der Player-Write
  // (503), ist msgId noch nicht verbraucht und der Retry
  // speichert den Player; Topten ist dann schon aktuell.
  await updateTopten(kv, r.area, toptenEntry(rec));
  await kv.put(key, JSON.stringify(rec));
  if (anomalies.length) await logAnomalies(kv, anomalies);
  const out = { ok: true, stored: true, server: serverView(rec) };
  if (anomalies.length) {
    out.flagged = true;
    out.anomalies = anomalies.map((a) => a.type);
  }
  return json(out);
}

async function handlePlayer(url, kv) {
  const id = url.searchParams.get('id') || '';
  const area = url.searchParams.get('area') || '';
  const idHash = normHash(url.searchParams.get('idHash') || '');
  if (!validId(id)) return bad('id ungueltig');
  if (!validArea(area)) return bad('area ungueltig');
  if (!idHash) return bad('idHash ungueltig');
  const rec = await kvGetJson(kv, 'player:' + area + ':' + id);
  if (!rec) return bad('nicht gefunden', 404);
  if (rec.idHash !== idHash) return bad('idHash passt nicht', 403);
  return json({
    ok: true,
    player: {
      id: rec.id, name: rec.name, area: rec.area,
      geld: rec.geld, bank: rec.bank, debt: rec.debt,
      xp: rec.xp, vermoegen: vermoegenOf(rec),
      hands: rec.hands, wins: rec.wins, ts: rec.ts,
      save: rec.save || null,
    },
  });
}

async function handleTopten(url, kv) {
  const area = url.searchParams.get('area') || 'online';
  if (!validArea(area)) return bad('area ungueltig');
  const list = await kvGetJson(kv, 'topten:' + area);
  const rows = (Array.isArray(list) ? list : [])
    .filter((e) => e && validId(e.id))
    .sort((a, b) => b.vermoegen - a.vermoegen || b.xp - a.xp)
    .slice(0, MAX_TOPTEN_ROWS)
    .map((e) => ({
      id: e.id, name: e.name, vermoegen: e.vermoegen,
      geld: e.geld, bank: e.bank, debt: e.debt,
      xp: e.xp, ts: e.ts,
    }));
  return json({ ok: true, area, rows });
}

function handFingerprint(r, players) {
  // Ohne ts/msgId: ehrlicher Retry darf neue Werte dafuer
  // haben, Tisch/Host/Pot/Spieler muessen gleich bleiben.
  return JSON.stringify({
    tableId: r.tableId, hostId: r.hostId, area: r.area,
    pot: r.pot,
    players: players.slice()
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  });
}

async function handleHand(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  const handId = token(r.handId);
  const tableId = token(r.tableId);
  const msgId = token(r.msgId);
  if (!handId) return bad('handId ungueltig');
  if (!tableId) return bad('tableId ungueltig');
  if (!validId(r.hostId)) return bad('hostId ungueltig');
  if (!validArea(r.area)) return bad('area ungueltig');
  if (!intIn(r.pot, 0, Number.MAX_SAFE_INTEGER))
    return bad('pot unplausibel');
  if (!validTs(r.ts, nowMs)) return bad('ts unplausibel');
  if (!msgId) return bad('msgId ungueltig');
  if (!Array.isArray(r.players) ||
      r.players.length < 2 || r.players.length > 6)
    return bad('players ungueltig');
  const players = [];
  const seen = new Set();
  for (const p of r.players) {
    if (!p || typeof p !== 'object' || !validId(p.id) ||
        seen.has(p.id) ||
        !Number.isInteger(p.delta) ||
        !Number.isInteger(p.xpDelta))
      return bad('players ungueltig');
    seen.add(p.id);
    players.push({ id: p.id, delta: p.delta, xpDelta: p.xpDelta });
  }
  r.tableId = tableId;

  const key = 'hand:' + handId;
  const existing = await kvGetJson(kv, key);
  if (existing) {
    if (existing.fingerprint === handFingerprint(r, players))
      return json({ ok: true, stored: false, duplicate: true });
    // Gleiche handId, anderer Inhalt: nie still uebernehmen.
    await logAnomalies(kv, [anomaly(nowMs, 'hand-widerspruch',
      r.area, r.hostId, 'handId schon gezaehlt, Inhalt anders')]);
    return json({
      ok: true, stored: false, duplicate: true, flagged: true,
      anomalies: ['hand-widerspruch'],
    });
  }

  const anomalies = [];
  const sum = players.reduce((s, p) => s + p.delta, 0);
  if (sum !== 0)
    anomalies.push(anomaly(nowMs, 'hand-summe', r.area,
      r.hostId, 'Summe delta ' + sum + ' statt 0, pot ' + r.pot));
  if (r.pot > MAX_POT)
    anomalies.push(anomaly(nowMs, 'hand-pot-zu-gross', r.area,
      r.hostId, 'pot ' + r.pot));
  if (players.some((p) => Math.abs(p.delta) > r.pot + MAX_DELTA_OVER_POT))
    anomalies.push(anomaly(nowMs, 'hand-delta-zu-gross', r.area,
      r.hostId, 'delta ueber pot+' + MAX_DELTA_OVER_POT +
      ', pot ' + r.pot));
  if (players.some((p) => p.xpDelta < 0 || p.xpDelta > MAX_XP_DELTA))
    anomalies.push(anomaly(nowMs, 'hand-xp', r.area, r.hostId,
      'xpDelta ausserhalb 0..' + MAX_XP_DELTA));
  if (anomalies.length) {
    // Ungueltige Hand: nur Anomalie-Log (1 Write), kein
    // hand-Key - eine korrigierte Meldung mit gleicher
    // handId kann danach noch gueltig gezaehlt werden.
    await logAnomalies(kv, anomalies);
    return json({
      ok: true, stored: false, flagged: true,
      anomalies: anomalies.map((a) => a.type),
    });
  }

  await kv.put(key, JSON.stringify({
    handId, tableId, hostId: r.hostId, area: r.area,
    pot: r.pot, ts: r.ts, msgId, players,
    fingerprint: handFingerprint(r, players),
    storedAt: nowMs,
  }), { expirationTtl: HAND_TTL_SECONDS });
  await noteValidHand(kv, nowMs);
  return json({ ok: true, stored: true });
}


function referralReject(reason, status) {
  return json({ ok: false, reason }, status || 200);
}
async function referralPlayerOk(kv, id, idHash) {
  const rec = await kvGetJson(kv, 'player:online:' + id);
  if (!rec) return null;
  return rec.idHash === idHash ? rec : false;
}
async function handleReferralCreate(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!validId(r.id)) return bad('id ungueltig');
  const idHash = normHash(r.idHash);
  const codeHash = normHash(r.codeHash);
  if (!idHash || !codeHash) return bad('hash ungueltig');
  const deviceHash = r.deviceHash ? normHash(r.deviceHash) : '';
  if (r.deviceHash && !deviceHash) return bad('deviceHash ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const player = await referralPlayerOk(kv, r.id, idHash);
  if (player === null) return referralReject('erst-sync', 409);
  if (player === false) return bad('idHash passt nicht', 403);
  const key = 'referral-code:' + codeHash;
  const existing = await kvGetJson(kv, key);
  if (existing) {
    if (existing.inviterId !== r.id)
      return referralReject('code-fremd', 409);
    return json({ ok: true, stored: false, duplicate: true });
  }
  await kv.put(key, JSON.stringify({
    inviterId: r.id, deviceHash: deviceHash || null,
    createdAt: nowMs, redeemedBy: null, redeemedAt: 0,
    creditId: null, friendAck: false,
  }));
  return json({ ok: true, stored: true });
}
async function handleReferralClaim(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  const codeHash = normHash(r.codeHash);
  if (!codeHash) return bad('codeHash ungueltig');
  if (!validId(r.inviterId) || !validId(r.newId))
    return bad('id ungueltig');
  const newIdHash = normHash(r.newIdHash);
  if (!newIdHash) return bad('newIdHash ungueltig');
  const deviceHash = r.deviceHash ? normHash(r.deviceHash) : '';
  if (r.deviceHash && !deviceHash) return bad('deviceHash ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  if (r.guest) {
    await logAnomalies(kv, [anomaly(nowMs, 'referral-gast',
      'online', r.newId, 'Gast-Claim abgelehnt')]);
    return referralReject('guest');
  }
  if (r.newId === r.inviterId) {
    await logAnomalies(kv, [anomaly(nowMs, 'referral-selbst',
      'online', r.newId, 'Selbst-Werbung abgelehnt')]);
    return referralReject('self');
  }
  const key = 'referral-code:' + codeHash;
  const code = await kvGetJson(kv, key);
  if (!code || code.inviterId !== r.inviterId)
    return referralReject('code-unknown');
  if (code.redeemedBy) {
    if (code.redeemedBy === r.newId)
      return json({
        ok: true, duplicate: true,
        friendGeld: code.friendAck ? 0 : REFERRAL_FRIEND_GELD,
        inviterGeld: REFERRAL_INVITER_GELD,
      });
    return referralReject('already-redeemed');
  }
  const byKey = 'referral-by:' + r.newId;
  if (await kvGetJson(kv, byKey))
    return referralReject('already-referred');
  if (deviceHash && code.deviceHash &&
      deviceHash === code.deviceHash) {
    await logAnomalies(kv, [anomaly(nowMs, 'referral-gleiches-geraet',
      'online', r.newId, 'Gleiches Geraet wie Werber')]);
    return referralReject('same-device');
  }
  const devKey = deviceHash ? 'referral-device:' + deviceHash : null;
  if (devKey && await kvGetJson(kv, devKey))
    return referralReject('device-used');
  const creditKey0 = 'referral-credit:' + r.inviterId;
  const oldCredits0 = await kvGetJson(kv, creditKey0);
  const earnedFriends = Array.isArray(oldCredits0)
    ? oldCredits0.filter((c) => c &&
        c.amount === REFERRAL_INVITER_GELD).length : 0;
  if (earnedFriends >= REFERRAL_MAX_FRIENDS)
    return referralReject('referral-cap');
  const creditId = 'ref-' + codeHash.slice(0, 24);
  code.redeemedBy = r.newId;
  code.redeemedAt = nowMs;
  code.creditId = creditId;
  await kv.put(key, JSON.stringify(code));
  await kv.put(byKey, JSON.stringify({
    inviterId: r.inviterId, codeHash, at: nowMs,
  }));
  if (devKey)
    await kv.put(devKey, JSON.stringify({
      newId: r.newId, at: nowMs,
    }));
  const creditKey = creditKey0;
  const list = Array.isArray(oldCredits0) ? oldCredits0 : [];
  if (!list.some((c) => c && c.creditId === creditId))
    list.push({
      creditId, amount: REFERRAL_INVITER_GELD,
      at: nowMs, applied: false,
    });
  await kv.put(creditKey,
    JSON.stringify(list.slice(-MAX_REFERRAL_CREDITS)));
  return json({
    ok: true, friendGeld: REFERRAL_FRIEND_GELD,
    inviterGeld: REFERRAL_INVITER_GELD,
  });
}
async function handleReferralStatus(url, kv) {
  const id = url.searchParams.get('id') || '';
  const idHash = normHash(url.searchParams.get('idHash') || '');
  if (!validId(id)) return bad('id ungueltig');
  if (!idHash) return bad('idHash ungueltig');
  const player = await referralPlayerOk(kv, id, idHash);
  if (player === null) return bad('nicht gefunden', 404);
  if (player === false) return bad('idHash passt nicht', 403);
  const list = await kvGetJson(kv, 'referral-credit:' + id);
  const credits = (Array.isArray(list) ? list : [])
    .filter((c) => c && !c.applied &&
      c.amount === REFERRAL_INVITER_GELD)
    .map((c) => ({
      creditId: c.creditId, amount: c.amount, at: c.at,
    }));
  return json({ ok: true, credits });
}
async function handleReferralAck(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!validId(r.id)) return bad('id ungueltig');
  const idHash = normHash(r.idHash);
  if (!idHash) return bad('idHash ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const player = await referralPlayerOk(kv, r.id, idHash);
  if (player === null) return referralReject('erst-sync', 409);
  if (player === false) return bad('idHash passt nicht', 403);
  let changed = false;
  if (Array.isArray(r.creditIds) && r.creditIds.length) {
    const creditKey = 'referral-credit:' + r.id;
    const list = await kvGetJson(kv, creditKey);
    if (Array.isArray(list)) {
      list.forEach((c) => {
        if (c && r.creditIds.includes(c.creditId) && !c.applied) {
          c.applied = true; changed = true;
        }
      });
      if (changed) await kv.put(creditKey, JSON.stringify(list));
    }
  }
  const codeHash = r.codeHash ? normHash(r.codeHash) : '';
  if (codeHash) {
    const key = 'referral-code:' + codeHash;
    const code = await kvGetJson(kv, key);
    if (code && code.redeemedBy === r.id && !code.friendAck) {
      code.friendAck = true;
      await kv.put(key, JSON.stringify(code));
      changed = true;
    }
  }
  return json({ ok: true, stored: changed });
}

/* Host handover chain (3.19): exactly one host per table and
   epoch beside the MQTT phone way. Higher epoch (later link in
   the chain) wins; competing claims of the same epoch are
   decided by the join row (earliest human), and every real
   contradiction is logged as an anomaly, never silently
   overwritten. One KV write per handover, TTL one day. */
const TABLE_HOST_TTL_SECONDS = 86400;
function hostRank(order, a, b) {
  const list = Array.isArray(order) ? order : [];
  const ia = list.indexOf(a), ib = list.indexOf(b);
  if (ia < 0 || ib < 0) return null;
  return ia < ib ? a : b;
}
async function handleTableHost(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  const tableId = token(r.tableId);
  if (!tableId) return bad('tableId ungueltig');
  if (!validId(r.newHostId)) return bad('newHostId ungueltig');
  const oldHostId = r.oldHostId ? String(r.oldHostId) : '';
  if (oldHostId && !validId(oldHostId)) return bad('oldHostId ungueltig');
  if (!intIn(r.epoch, 0, 100000)) return bad('epoch unplausibel');
  const order = Array.isArray(r.order)
    ? r.order.filter((id) => validId(id)).slice(0, 6) : [];
  const hostName = cleanName(r.newHostName);
  if (hostName === null) return bad('newHostName ungueltig');
  const reason = typeof r.reason === 'string'
    ? r.reason.replace(/[^a-z-]/gi, '').slice(0, 24) : 'leave';
  if (!validTs(r.ts, nowMs)) return bad('ts unplausibel');
  const msgId = token(r.msgId);
  if (!msgId) return bad('msgId ungueltig');

  const key = 'table-host:' + tableId;
  const prev = await kvGetJson(kv, key);
  const view = (rec, extra) => json(Object.assign({
    ok: true, hostId: rec.hostId, hostName: rec.hostName,
    epoch: rec.epoch, order: rec.order || [],
  }, extra || {}));
  if (prev && Array.isArray(prev.msgIds) && prev.msgIds.includes(msgId))
    return view(prev, { stored: false, duplicate: true });

  const store = async (hostId, name, ord) => {
    const rec = {
      hostId, hostName: name, epoch: r.epoch,
      order: ord && ord.length ? ord : order,
      oldHostId, reason, updated: nowMs,
      msgIds: ((prev && prev.msgIds) || []).concat([msgId]).slice(-30),
    };
    await kv.put(key, JSON.stringify(rec),
      { expirationTtl: TABLE_HOST_TTL_SECONDS });
    return rec;
  };

  if (!prev || r.epoch > prev.epoch) {
    const rec = await store(r.newHostId, hostName, order);
    return view(rec, { stored: true });
  }
  if (r.epoch < prev.epoch) {
    await logAnomalies(kv, [anomaly(nowMs, 'host-alt', 'online',
      r.newHostId, 'Alter Host-Claim Epoche ' + r.epoch +
      ' gegen ' + prev.epoch + ' abgelehnt')]);
    return view(prev, { stored: false, anomaly: 'host-alt' });
  }
  /* Same epoch: same host is a duplicate, a different host is
     a double claim - the join row decides. */
  if (prev.hostId === r.newHostId)
    return view(prev, { stored: false, duplicate: true });
  const winner = hostRank(prev.order, prev.hostId, r.newHostId) ||
    hostRank(order, prev.hostId, r.newHostId) || prev.hostId;
  await logAnomalies(kv, [anomaly(nowMs, 'host-doppelt', 'online',
    r.newHostId, 'Doppelter Host-Claim Epoche ' + r.epoch +
    ', Beitrittsreihe entscheidet')]);
  if (winner === r.newHostId) {
    const rec = await store(r.newHostId, hostName,
      (prev.order && prev.order.length) ? prev.order : order);
    return view(rec, { stored: true, anomaly: 'host-doppelt' });
  }
  return view(prev, { stored: false, anomaly: 'host-doppelt' });
}
async function handleTableHostGet(url, kv) {
  const tableId = token(url.searchParams.get('tableId') || '');
  if (!tableId) return bad('tableId ungueltig');
  const rec = await kvGetJson(kv, 'table-host:' + tableId);
  if (!rec) return bad('nicht gefunden', 404);
  return json({
    ok: true, hostId: rec.hostId, hostName: rec.hostName,
    epoch: rec.epoch, order: rec.order || [], updated: rec.updated,
  });
}

async function handleAnomalies(kv) {
  const list = await kvGetJson(kv, 'anomalies:latest');
  const all = Array.isArray(list) ? list : [];
  return json({
    ok: true,
    count: all.length, // gedeckelt bei 100 (Liste, kein Zaehler)
    recent: all.slice(-20).reverse(),
  });
}

export async function handle(request, env) {
  const url = new URL(request.url);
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
  const kv = env && env.POKER;
  const path = url.pathname;
  const routes = {
    '/health': 'GET', '/sync': 'POST', '/player': 'GET',
    '/topten': 'GET', '/hand': 'POST', '/anomalies': 'GET',
    '/referral/create': 'POST', '/referral/claim': 'POST',
    '/referral/status': 'GET', '/referral/ack': 'POST',
    '/table-host': null, // GET + POST, checked below
  };
  if (!(path in routes)) return bad('nicht gefunden', 404);
  if (path === '/table-host') {
    if (request.method !== 'GET' && request.method !== 'POST')
      return bad('Methode', 405);
  } else if (request.method !== routes[path]) return bad('Methode', 405);
  if (path === '/health')
    return json({
      ok: true, service: SERVICE, version: VERSION, kv: !!kv,
    });
  if (!kv) return bad('KV-Binding POKER fehlt', 503);

  const nowMs = Date.now();
  const ip = request.headers.get('cf-connecting-ip') || '';
  if (rateLimited(request.method, ip, nowMs))
    return bad('zu viele Anfragen', 429);

  try {
    if (path === '/sync') return await handleSync(request, kv, nowMs);
    if (path === '/player') return await handlePlayer(url, kv);
    if (path === '/topten') return await handleTopten(url, kv);
    if (path === '/hand') return await handleHand(request, kv, nowMs);
    if (path === '/anomalies') return await handleAnomalies(kv);
    if (path === '/referral/create')
      return await handleReferralCreate(request, kv, nowMs);
    if (path === '/referral/claim')
      return await handleReferralClaim(request, kv, nowMs);
    if (path === '/referral/status')
      return await handleReferralStatus(url, kv);
    if (path === '/referral/ack')
      return await handleReferralAck(request, kv, nowMs);
    if (path === '/table-host' && request.method === 'POST')
      return await handleTableHost(request, kv, nowMs);
    if (path === '/table-host')
      return await handleTableHostGet(url, kv);
  } catch (e) {
    // Z. B. KV-Free-Limit erreicht: App faellt auf Handy/MQTT
    // zurueck, nichts geht verloren.
    return bad('Speicher nicht erreichbar', 503);
  }
  return bad('nicht gefunden', 404);
}

export default {
  fetch(request, env) { return handle(request, env); },
};
