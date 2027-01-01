// PokerPalast Server-Schutz 3.31: Highscores + Multiplayer-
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
//                    version:'3.36', kv:bool}
//   POST /sync   JSON {id:'XXXX-XXXX', idHash:64hex, name,
//     area:'online'|'computer', geld,bank,debt,credit,xp,
//     hands,wins, ts, msgId, save?:string<=200000}
//     save:'' zaehlt wie weggelassen (Backup bleibt, 3.24).
//     Client-ts wird serverseitig geklemmt (max. 5 min Zukunft,
//     max. 7 Tage Vergangenheit); die Sprung-Erlaubnis waechst
//     aus Server-Zeit seit dem letzten gespeicherten Sync in
//     einer Erlaubnis-Bank (Basis nicht pro Sync wiederholbar).
//     -> {ok:true, stored:bool, duplicate?:bool,
//         flagged?:bool, anomalies?:[types],
//         server:{geld,bank,debt,credit,xp,vermoegen,ts}}
//     vermoegen = geld + bank + credit - debt, exakt die
//     Top-Ten-Formel der App (Geld + Bank + Verliehenes -
//     Schulden). Replay (msgId unter den letzten 30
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
//        sonst 404 (kein Record) / 403 (Hash falsch), ohne Daten.
//        Ist ein Geraet gebunden (3.31), gibt GET den Save nicht
//        mehr heraus (deviceRequired:true, save:null).
//   POST /player-pull {id,area,idHash,deviceToken}
//     -> wie GET /player inkl. save, aber nur fuer ein
//        gekoppeltes Geraet (oder Bestand ohne Bindung).
//   POST /pair/create {id,idHash,deviceToken,codeHash,msgId,ts}
//     -> Kopplungscode (nur Hash, 10 Min.) von einem gebundenen
//        Geraet; Bestand ohne Bindung bindet ehrlich zuerst.
//   POST /pair/claim {id,idHash,deviceToken,codeHash,msgId,ts}
//     -> zweites Geraet mit gueltigem Code koppeln (max. 5).
//   Neutrale Online-Turniere (3.31): Server/System ist die
//   Turnierleitung - kein Spieler-Host, kein Kick, kein
//   Host-Startknopf. Spieler melden sich an, Start wenn voll
//   (6) automatisch oder durch jeden Angemeldeten gleich,
//   Server waehlt die technische Spielleitung per Zufall aus
//   den Angemeldeten (keine Host-Rechte), Ausscheiden/Preise
//   werden neutral protokolliert und die Preis-Summe geprueft.
//   POST /tourney/create|join|start|leave|finish, GET
//   /tourney/list, GET /tourney/status?tourneyId=
//   Geraetezeichen (3.31): geheimes Zeichen je Installation,
//   App sendet nur einen daraus abgeleiteten Token-Hash ueber
//   HTTPS, Server speichert nur dessen SHA-256-Hash in
//   devices:<id>. Bestand ohne Bindung wird beim ersten Sync
//   mit Token gebunden, niemand ausgesperrt; danach kann eine
//   fremde ID-Kopie ohne Zeichen nichts lesen/ueberschreiben.
//   Gast-ID hat eigene Bindung/Kopplung, nie mit Haupt-ID
//   gemischt.
//   GET  /topten?area=online
//     -> {ok:true, area, rows:[max. 10, vermoegen desc]}
//        (kein idHash/save in rows)
//   POST /hand   JSON {handId,tableId,hostId,area,pot,ts,
//     msgId, players:[{id,delta,xpDelta}]}
//     -> {ok:true, stored, duplicate?, flagged?, anomalies?}
//     2..6 Spieler (Bot-IDs bot-<charakter>-<sitz>-<token>
//     erlaubt, Melder/Host ist ein Mensch und muss Spieler
//     sein), Summe delta muss 0 sein (Geld-Erhaltung),
//     |delta|<=pot+10000, pot<=1.000.000, xpDelta 0..150,
//     sonst flagged + protokolliert, nicht als gueltig gezaehlt.
//     Replay handId -> duplicate (KV hand:<handId>, TTL 7 Tage,
//     nur gueltige Haende werden geschrieben).
//   POST /referral/create {id,idHash,codeHash,deviceHash
//     (Pflicht, 64hex),msgId,ts}
//     -> {ok:true, stored} Code-Hash an die eigene Spiele-ID
//        binden (Player-Record muss existieren, idHash muss
//        passen). Nur der Hash, nie der Code selbst.
//   POST /referral/claim {codeHash,inviterId,newId,newIdHash,
//     guest,deviceHash (Pflicht, 64hex),msgId,ts}
//     Replay heilt Teilfehler (fehlende by/device/credit-
//     Eintraege werden nachgetragen, 3.24).
//     -> {ok:true, friendGeld:100, inviterGeld:300} einmalig:
//        Code frei, neuer Spieler, kein Gast, nicht selbst,
//        nicht gleiches Geraet, Geraet/Spieler noch nie geworben.
//        Ablehnung {ok:false, reason} ohne Gutschrift.
//        Replay gleicher Spieler+Code vor Ack: friendGeld 100
//        erneut (App gutschreibt lokal nur einmal), danach 0.
//   GET  /referral/status?id=&idHash=
//     -> {ok:true, credits:[{creditId,amount:300,at,redeemedBy}]} offene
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
//     credit,xp,vermoegen,hands,wins,ts,serverTs,allowV/X/H,
//     referralSeen,idHash,save,msgIds[<=30]}
//     Write nur, wenn Werte/save sich aendern (nur neues ts
//     = 0 Writes, 3.24).
//   topten:<area>  Index-Liste max. 50 {id,name,vermoegen,
//     geld,bank,debt,credit,xp,ts}; Write nur bei Aenderung.
//   anomalies:latest  Liste max. 100 {ts,type,area,
//     idMaskiert,detail}; Write nur bei Auffaelligkeit
//     (alle Typen eines Vorgangs in einem Write; gleiche
//     Auffaelligkeit je Spieler/Typ hoechstens 1x/Minute und
//     Isolate, Schreibflut-Bremse 3.24).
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
// - Geraetezeichen (3.31): geheimes Zeichen je Installation,
//   nie sichtbar, Server kennt nur Hashes. Bestand ohne
//   Bindung bindet beim ersten Sync mit Token ehrlich; danach
//   braucht ein zweites Handy einen Kopplungscode (10 Min.)
//   vom gebundenen Geraet. Wer alle gebundenen Geraete
//   verliert, kommt nicht mehr an den Server-Stand, lokal
//   weiterspielen geht immer. idHash allein reicht ab Bindung
//   nicht mehr zum Lesen/Ueberschreiben.
// - idHash ist KEIN echtes Passwort (ehrlich, 3.24): Die App
//   leitet ihn stabil aus der Spiele-ID ab, wer die ID kennt,
//   kann ihn also berechnen und den Record lesen/syncen.
//   Sync mit anderem idHash als gespeichert wird mit 403
//   abgelehnt. Ein zufaelliges Geheimnis mit Rotation wurde
//   bewusst NICHT eingefuehrt: Nach Neuinstallation/neuem
//   Handy waere das Geheimnis weg und ehrliche Spieler
//   kaemen nicht mehr an ihr Server-Backup (Aussperrung).
//   Restgrenze: Spiele-ID nicht als Geheimnis behandeln;
//   lokales Geld/XP loescht der Server nie, Sprung-Regeln
//   begrenzen Ueberschreiben, Auffaelligkeiten werden
//   protokolliert.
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
//   Wachstum aus Server-Zeit (nicht Client-ts): Erlaubnis-
//   Bank vermoegen Basis 20.000 einmal, +20.000/Tag Server-
//   Zeit, gedeckelt 200.000, PLUS ehrliche Bankzinsen fuer
//   die Berlin-Tage seit letztem Sync (max. 365 Tage /
//   1.000.000), Computer-Bonus nur neue Berlin-Tage
//   (max. 600) und Werbe-Erlaubnis nur fuer NEUE Credits
//   einmal; xp Basis 5.000, +5.000/Tag, gedeckelt 50.000.
//   Verbrauchte Erlaubnis ist weg (nicht pro Sync neu).
//   wins>hands und sinkende hands/wins/xp sind auffaellig
//   (flagged, alter Stand bleibt, Handy behaelt lokal und
//   kann spaeter erneut syncen).
// - Haende meldet der Host selbst; geprueft werden nur
//   Erhaltung/Plausibilitaet/Replay, nicht das Spiel selbst.
// - KV ist eventually consistent (bis ca. 60 s Verzoegerung
//   an anderen Standorten); darum cacheTtl:30 beim Lesen und
//   MQTT/Handy als zweiter Weg.
// - Rate-Limit ist Best-Effort pro Worker-Isolate, ohne
//   KV-Schreibzugriffe dafuer.

export const VERSION = '3.40';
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
const TS_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const TS_PAST_WINDOW_MS = 7 * 86400000;
const ALLOW_V_CAP = 200000;
const ALLOW_X_CAP = 50000;
const ALLOW_H_BASE = 1000;
const ALLOW_H_PER_DAY = 1000;
const ALLOW_H_CAP = 10000;
const ANOMALY_THROTTLE_MS = 60000;
const MAX_EPOCH = 1000;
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
/* Allowance accrual (3.24) counts exact Europe/Berlin days
   of SERVER time since the last stored sync - never client
   ts, never a free day per sync. */
function berlinDayNumber(ms) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Berlin', year: 'numeric',
      month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(ms));
    const m = {};
    parts.forEach((p) => { m[p.type] = p.value; });
    return Math.round(Date.UTC(+m.year, +m.month - 1, +m.day) /
      86400000);
  } catch (e) {
    return Math.floor(ms / 86400000);
  }
}
function compBonusAllowance(area, berlinDays) {
  if (area !== 'computer') return 0;
  const days = Math.max(0, Math.floor(berlinDays) || 0);
  return Math.min(days, COMP_BONUS_MAX_DAYS) * COMP_BONUS_PER_DAY;
}
function bankInterestAllowance(prevBank, berlinDays) {
  let balance = Number(prevBank);
  if (!Number.isFinite(balance) || balance <= 0) return 0;
  let credits = Math.max(0, Math.floor(berlinDays) || 0);
  if (credits > 365) credits = 365;
  const start = balance;
  for (let i = 0; i < credits; i++) {
    balance += Math.min(balance, BANK_TIER_LIMIT) * BANK_RATE_FIRST +
      Math.max(0, balance - BANK_TIER_LIMIT) * BANK_RATE_REST;
    if (balance - start >= 1000000) return 1000000;
  }
  return Math.min(1000000, Math.round(balance - start));
}

const ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const BOT_ID_RE = /^bot-[a-z]{2,20}-[0-5]-[A-Za-z0-9]{1,32}$/;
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
function validTs(v) {
  return Number.isInteger(v) && v > 0;
}
/* Client ts is clamped server-side (3.24): never arbitrarily
   old or future, allowance never comes from client time. */
function clampTs(v, nowMs) {
  return Math.min(Math.max(v, nowMs - TS_PAST_WINDOW_MS),
    nowMs + TS_FUTURE_TOLERANCE_MS);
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
  return r.geld + r.bank + (r.credit || 0) - r.debt;
}
function serverView(rec) {
  return {
    geld: rec.geld, bank: rec.bank, debt: rec.debt,
    credit: rec.credit || 0,
    xp: rec.xp, vermoegen: vermoegenOf(rec), ts: rec.ts,
  };
}

async function kvGetJson(kv, key) {
  // cacheTtl 30 = kuerzestes erlaubtes KV-Cache-Fenster.
  const raw = await kv.get(key, { cacheTtl: 30 });
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

/* Device secret auth (3.31): the app sends a token derived
   from its secret installation mark; only SHA-256(token) is
   stored. Legacy records without a devices entry bind on the
   first sync that carries a token - nobody is locked out. */
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf),
    (b) => b.toString(16).padStart(2, '0')).join('');
}
const MAX_DEVICES = 5;
const PAIR_TTL_SECONDS = 600;
async function deviceState(kv, id) {
  const rec = await kvGetJson(kv, 'devices:' + id);
  if (!rec || !Array.isArray(rec.hashes) || !rec.hashes.length)
    return null;
  return rec;
}
/* Returns {bound, allowed, tokenHash}. No devices entry yet =
   legacy: allowed, and bind=true when a token is present. */
async function deviceCheck(kv, id, deviceToken) {
  const tokenHash = normHash(deviceToken)
    ? await sha256Hex('pokerpalast-device-token:' +
        normHash(deviceToken)) : '';
  const rec = await deviceState(kv, id);
  if (!rec) return { bound: false, allowed: true, tokenHash,
    bind: !!tokenHash };
  return { bound: true, tokenHash,
    allowed: !!tokenHash && rec.hashes.includes(tokenHash),
    bind: false };
}
async function deviceBind(kv, id, tokenHash, nowMs) {
  if (!tokenHash) return false;
  const rec = await deviceState(kv, id);
  const hashes = rec ? rec.hashes.slice() : [];
  if (hashes.includes(tokenHash)) return true;
  if (hashes.length >= MAX_DEVICES) return false;
  hashes.push(tokenHash);
  await kv.put('devices:' + id, JSON.stringify(
    { hashes, updated: nowMs }));
  return true;
}

// Auffaelligkeiten an anomalies:latest anhaengen (max. 100).
// Alle Eintraege eines Vorgangs = genau ein KV-Write.
// Fehler werden geschluckt: Protokoll darf den Vorgang
// (flagged-Antwort bzw. gespeicherten ersten Sync) nicht
// in einen 503 verwandeln.
const anomalyLastLogged = new Map(); // type|area|id -> ms
async function logAnomalies(kv, rawEntries) {
  /* Flood brake (3.24): the same anomaly for the same player
     is written at most once per minute per isolate; the
     flagged answer itself is never throttled. */
  const seen = new Set();
  const entries = (rawEntries || []).filter((e) => {
    const key = e.type + '|' + e.area + '|' + e.idMaskiert;
    if (seen.has(key)) return false;
    seen.add(key);
    const last = anomalyLastLogged.get(key) || 0;
    if (e.ts - last < ANOMALY_THROTTLE_MS) return false;
    anomalyLastLogged.set(key, e.ts);
    return true;
  });
  if (anomalyLastLogged.size > 10000) anomalyLastLogged.clear();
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
    credit: rec.credit || 0,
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
  const creditIn = r.credit === undefined ? 0 : r.credit;
  if (!intIn(creditIn, 0, MAX_GELD)) return bad('credit unplausibel');
  if (!intIn(r.xp, 0, MAX_XP)) return bad('xp unplausibel');
  if (!intIn(r.hands, 0, MAX_COUNT)) return bad('hands unplausibel');
  if (!intIn(r.wins, 0, MAX_COUNT)) return bad('wins unplausibel');
  if (!validTs(r.ts, nowMs)) return bad('ts unplausibel');
  const msgId = token(r.msgId);
  if (!msgId) return bad('msgId ungueltig');
  /* save:'' is like omitted (3.24): never deletes the backup. */
  const hasSave = r.save !== undefined && r.save !== null &&
    r.save !== '';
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
  const dev = await deviceCheck(kv, r.id, r.deviceToken);
  if (dev.bound && !dev.allowed) {
    await logAnomalies(kv, [anomaly(nowMs,
      'geraet-nicht-gekoppelt', r.area, r.id,
      'Sync ohne gekoppeltes Geraetezeichen abgelehnt')]);
    return json({ ok: true, stored: false, flagged: true,
      deviceRequired: true,
      anomalies: ['geraet-nicht-gekoppelt'],
      server: prev ? serverView(prev) : null });
  }
  if (prev && Array.isArray(prev.msgIds) &&
      prev.msgIds.includes(msgId)) {
    // Replay: schon gezaehlt, kein Write, Serverstand bleibt.
    return json({
      ok: true, stored: false, duplicate: true,
      server: serverView(prev),
    });
  }
  const effTs = clampTs(r.ts, nowMs);
  if (prev && effTs < prev.ts - TS_FUTURE_TOLERANCE_MS) {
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
  const credit = r.area === 'computer' ? 0 : creditIn;
  const vermoegen = r.geld + bank + credit - r.debt;
  const anomalies = [];
  let allowV = JUMP_VERMOEGEN_BASE;
  let allowX = JUMP_XP_BASE;
  let allowH = ALLOW_H_BASE;
  let referralSeen = 0;
  if (prev) {
    /* Allowance bank (3.24): base once, then accrual from
       SERVER time since the last stored sync. Consumed
       allowance is gone - syncing again does not refill it.
       A flagged sync stores nothing, so allowance keeps
       accruing and an honest player can sync later; local
       Geld/XP on the phone is never touched. */
    const prevServerTs = Number.isInteger(prev.serverTs)
      ? prev.serverTs : clampTs(prev.ts || nowMs, nowMs);
    const elapsedDays = Math.max(0,
      (nowMs - prevServerTs) / 86400000);
    const berlinDays = Math.max(0,
      berlinDayNumber(nowMs) - berlinDayNumber(prevServerTs));
    const interestAllow = bankInterestAllowance(prev.bank, berlinDays);
    const bonusAllow = compBonusAllowance(r.area, berlinDays);
    let referralAllow = 0;
    if (r.area === 'online') {
      const credits = await kvGetJson(kv,
        'referral-credit:' + r.id);
      const totalCredits = Array.isArray(credits)
        ? Math.min(REFERRAL_MAX_FRIENDS, credits.filter((c) =>
            c && c.amount === REFERRAL_INVITER_GELD).length) : 0;
      const seenBefore = Number.isInteger(prev.referralSeen)
        ? prev.referralSeen : totalCredits; // legacy: counted
      referralSeen = totalCredits;
      referralAllow = Math.max(0, totalCredits - seenBefore) *
        REFERRAL_INVITER_GELD;
    }
    const prevAllowV = Number.isFinite(prev.allowV)
      ? Math.max(0, Math.min(ALLOW_V_CAP, prev.allowV))
      : JUMP_VERMOEGEN_BASE;
    const prevAllowX = Number.isFinite(prev.allowX)
      ? Math.max(0, Math.min(ALLOW_X_CAP, prev.allowX))
      : JUMP_XP_BASE;
    const prevAllowH = Number.isFinite(prev.allowH)
      ? Math.max(0, Math.min(ALLOW_H_CAP, prev.allowH))
      : ALLOW_H_BASE;
    allowV = Math.min(ALLOW_V_CAP, prevAllowV +
      elapsedDays * JUMP_VERMOEGEN_PER_DAY) + interestAllow +
      bonusAllow + referralAllow;
    allowX = Math.min(ALLOW_X_CAP, prevAllowX +
      elapsedDays * JUMP_XP_PER_DAY);
    allowH = Math.min(ALLOW_H_CAP, prevAllowH +
      elapsedDays * ALLOW_H_PER_DAY);
    const jumpV = vermoegen - vermoegenOf(prev);
    if (jumpV > allowV)
      anomalies.push(anomaly(nowMs, 'vermoegen-sprung',
        r.area, r.id, 'vermoegen ' + vermoegenOf(prev) +
        '->' + vermoegen + ', erlaubt +' + Math.floor(allowV) +
        ' (davon Zinsen +' + interestAllow +
        ', Computer-Bonus +' + bonusAllow +
        ', Werbung neu +' + referralAllow + ')'));
    const jumpX = r.xp - prev.xp;
    if (jumpX > allowX)
      anomalies.push(anomaly(nowMs, 'xp-sprung', r.area, r.id,
        'xp ' + prev.xp + '->' + r.xp +
        ', erlaubt +' + Math.floor(allowX)));
    if (r.wins > r.hands)
      anomalies.push(anomaly(nowMs, 'wins-ueber-hands',
        r.area, r.id, 'wins ' + r.wins + ' > hands ' + r.hands));
    if (r.hands < prev.hands)
      anomalies.push(anomaly(nowMs, 'hands-sinkt', r.area, r.id,
        'hands ' + prev.hands + '->' + r.hands));
    if (r.wins < prev.wins)
      anomalies.push(anomaly(nowMs, 'wins-sinkt', r.area, r.id,
        'wins ' + prev.wins + '->' + r.wins));
    if (r.xp < prev.xp)
      anomalies.push(anomaly(nowMs, 'xp-sinkt', r.area, r.id,
        'xp ' + prev.xp + '->' + r.xp));
    const jumpH = r.hands - prev.hands;
    if (jumpH > allowH)
      anomalies.push(anomaly(nowMs, 'hands-sprung', r.area, r.id,
        'hands ' + prev.hands + '->' + r.hands +
        ', erlaubt +' + Math.floor(allowH)));
    if (anomalies.length) {
      await logAnomalies(kv, anomalies);
      return json({
        ok: true, stored: false, flagged: true,
        anomalies: anomalies.map((a) => a.type),
        server: serverView(prev),
      });
    }
    allowV = Math.max(0, allowV - Math.max(0, jumpV));
    allowX = Math.max(0, allowX - Math.max(0, jumpX));
    allowH = Math.max(0, allowH - Math.max(0, jumpH));
  } else if (vermoegen > FIRST_SYNC_HIGH) {
    anomalies.push(anomaly(nowMs, 'erster-sync-hoch',
      r.area, r.id, 'erster Sync vermoegen ' + vermoegen));
  }

  const rec = {
    id: r.id, name, area: r.area,
    geld: r.geld, bank, debt: r.debt, credit, xp: r.xp,
    vermoegen, hands: r.hands, wins: r.wins, ts: effTs,
    serverTs: nowMs, allowV, allowX, allowH, referralSeen,
    idHash,
    // save weggelassen = alten Save behalten (Stats-Sync
    // ohne Spielstand loescht nichts).
    save: hasSave ? r.save : (prev ? prev.save || null : null),
    msgIds: (prev && Array.isArray(prev.msgIds)
      ? prev.msgIds : []).concat(msgId).slice(-MAX_MSG_IDS),
  };

  /* Unchanged values with only a new ts = 0 writes (3.24). */
  const unchanged = prev &&
    prev.name === rec.name && prev.geld === rec.geld &&
    prev.bank === rec.bank && prev.debt === rec.debt &&
    (prev.credit || 0) === rec.credit &&
    prev.xp === rec.xp && prev.hands === rec.hands &&
    prev.wins === rec.wins &&
    (prev.save || null) === rec.save &&
    (prev.idHash || idHash) === idHash;
  if (unchanged) {
    // Kein Player-Write. msgId wird bewusst nicht nachgetragen
    // (sonst waere jeder Retry ein Write); ein Replay dieses
    // msgId ist wieder nur "unveraendert". Topten-Index wird
    // trotzdem geprueft (1 Read, Write nur bei Abweichung),
    // damit ein frueherer Teil-Fehler sich selbst heilt.
    await updateTopten(kv, r.area, toptenEntry(prev));
    if (dev.bind) await deviceBind(kv, r.id, dev.tokenHash, nowMs);
    return json({ ok: true, stored: false, server: serverView(prev),
      deviceBound: dev.bound || dev.bind });
  }

  // Erst Topten, dann Player: Scheitert der Player-Write
  // (503), ist msgId noch nicht verbraucht und der Retry
  // speichert den Player; Topten ist dann schon aktuell.
  await updateTopten(kv, r.area, toptenEntry(rec));
  await kv.put(key, JSON.stringify(rec));
  if (dev.bind) await deviceBind(kv, r.id, dev.tokenHash, nowMs);
  if (anomalies.length) await logAnomalies(kv, anomalies);
  const out = { ok: true, stored: true, server: serverView(rec),
    deviceBound: dev.bound || dev.bind };
  if (anomalies.length) {
    out.flagged = true;
    out.anomalies = anomalies.map((a) => a.type);
  }
  return json(out);
}

async function playerView(kv, rec, includeSave) {
  return {
    id: rec.id, name: rec.name, area: rec.area,
    geld: rec.geld, bank: rec.bank, debt: rec.debt,
    credit: rec.credit || 0,
    xp: rec.xp, vermoegen: vermoegenOf(rec),
    hands: rec.hands, wins: rec.wins, ts: rec.ts,
    save: includeSave ? (rec.save || null) : null,
  };
}
async function handlePlayerPull(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!validId(r.id)) return bad('id ungueltig');
  if (!validArea(r.area)) return bad('area ungueltig');
  const idHash = normHash(r.idHash);
  if (!idHash) return bad('idHash ungueltig');
  const rec = await kvGetJson(kv, 'player:' + r.area + ':' + r.id);
  if (!rec) return bad('nicht gefunden', 404);
  if (rec.idHash !== idHash) return bad('idHash passt nicht', 403);
  const dev = await deviceCheck(kv, r.id, r.deviceToken);
  if (dev.bound && !dev.allowed) {
    await logAnomalies(kv, [anomaly(nowMs,
      'geraet-nicht-gekoppelt', r.area, r.id,
      'Spielstand-Lesen ohne gekoppeltes Geraet abgelehnt')]);
    return json({ ok: false, deviceRequired: true,
      error: 'geraet nicht gekoppelt' }, 403);
  }
  return json({ ok: true, deviceBound: dev.bound,
    player: await playerView(kv, rec, true) });
}
async function handlePairCreate(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!validId(r.id)) return bad('id ungueltig');
  const idHash = normHash(r.idHash);
  const codeHash = normHash(r.codeHash);
  if (!idHash || !codeHash) return bad('hash ungueltig');
  if (!normHash(r.deviceToken)) return bad('deviceToken ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const player = await referralPlayerOk(kv, r.id, idHash);
  if (player === null) return bad('nicht gefunden', 404);
  if (player === false) return bad('idHash passt nicht', 403);
  const dev = await deviceCheck(kv, r.id, r.deviceToken);
  if (dev.bound && !dev.allowed) {
    await logAnomalies(kv, [anomaly(nowMs,
      'geraet-nicht-gekoppelt', 'online', r.id,
      'Kopplungscode ohne gekoppeltes Geraet abgelehnt')]);
    return json({ ok: false, deviceRequired: true,
      error: 'geraet nicht gekoppelt' }, 403);
  }
  if (dev.bind) await deviceBind(kv, r.id, dev.tokenHash, nowMs);
  const storedCodeHash = await sha256Hex(
    'pokerpalast-pair-code:' + codeHash);
  await kv.put('pair:' + r.id, JSON.stringify({
    codeHash: storedCodeHash, createdBy: dev.tokenHash,
    expiresAt: nowMs + PAIR_TTL_SECONDS * 1000,
  }), { expirationTtl: PAIR_TTL_SECONDS });
  return json({ ok: true, stored: true,
    expiresAt: nowMs + PAIR_TTL_SECONDS * 1000 });
}
async function handlePairClaim(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!validId(r.id)) return bad('id ungueltig');
  const idHash = normHash(r.idHash);
  const codeHash = normHash(r.codeHash);
  if (!idHash || !codeHash) return bad('hash ungueltig');
  if (!normHash(r.deviceToken)) return bad('deviceToken ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const player = await referralPlayerOk(kv, r.id, idHash);
  if (player === null) return bad('nicht gefunden', 404);
  if (player === false) return bad('idHash passt nicht', 403);
  const pair = await kvGetJson(kv, 'pair:' + r.id);
  const storedCodeHash = await sha256Hex(
    'pokerpalast-pair-code:' + codeHash);
  if (!pair || pair.expiresAt < nowMs ||
      pair.codeHash !== storedCodeHash) {
    await logAnomalies(kv, [anomaly(nowMs, 'kopplung-falsch',
      'online', r.id, 'Kopplungscode falsch oder abgelaufen')]);
    return json({ ok: false, reason: 'pair-code' }, 403);
  }
  const dev = await deviceCheck(kv, r.id, r.deviceToken);
  if (dev.bound && dev.allowed) {
    await kv.put('pair:' + r.id, JSON.stringify(
      { codeHash: '', expiresAt: 0 }), { expirationTtl: 60 });
    return json({ ok: true, stored: false, duplicate: true });
  }
  const okBind = await deviceBind(kv, r.id, dev.tokenHash, nowMs);
  if (!okBind)
    return json({ ok: false, reason: 'device-limit' }, 409);
  await kv.put('pair:' + r.id, JSON.stringify(
    { codeHash: '', expiresAt: 0 }), { expirationTtl: 60 });
  return json({ ok: true, stored: true });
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
  const bound = !!(await deviceState(kv, id));
  return json({
    ok: true, deviceBound: bound, deviceRequired: bound,
    player: await playerView(kv, rec, !bound),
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
      credit: e.credit || 0,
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
    /* Bot hands count too (3.24): bot ids are accepted, the
       reporting host stays a human player (checked below). */
    if (!p || typeof p !== 'object' ||
        !(validId(p.id) || BOT_ID_RE.test(p.id || '')) ||
        seen.has(p.id) ||
        !Number.isInteger(p.delta) ||
        !Number.isInteger(p.xpDelta))
      return bad('players ungueltig');
    seen.add(p.id);
    players.push({ id: p.id, delta: p.delta, xpDelta: p.xpDelta });
  }
  if (!seen.has(r.hostId)) return bad('hostId kein Spieler');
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
async function referralDeviceOk(kv, id, deviceToken, nowMs, what) {
  const dev = await deviceCheck(kv, id, deviceToken);
  if (dev.bound && !dev.allowed) {
    await logAnomalies(kv, [anomaly(nowMs,
      'geraet-nicht-gekoppelt', 'online', id,
      what + ' ohne gekoppeltes Geraet abgelehnt')]);
    return false;
  }
  return true;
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
  const deviceHash = normHash(r.deviceHash);
  if (!deviceHash) return bad('deviceHash ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const player = await referralPlayerOk(kv, r.id, idHash);
  if (player === null) return referralReject('erst-sync', 409);
  if (player === false) return bad('idHash passt nicht', 403);
  if (!(await referralDeviceOk(kv, r.id, r.deviceToken, nowMs,
      'Werbe-Code')))
    return json({ ok: false, deviceRequired: true,
      error: 'geraet nicht gekoppelt' }, 403);
  const key = 'referral-code:' + codeHash;
  const existing = await kvGetJson(kv, key);
  if (existing) {
    if (existing.inviterId !== r.id)
      return referralReject('code-fremd', 409);
    return json({ ok: true, stored: false, duplicate: true });
  }
  await kv.put(key, JSON.stringify({
    inviterId: r.id, deviceHash,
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
  const deviceHash = normHash(r.deviceHash);
  if (!deviceHash) return bad('deviceHash ungueltig');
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
  const byKey = 'referral-by:' + r.newId;
  const devKey = 'referral-device:' + deviceHash;
  const creditKey = 'referral-credit:' + r.inviterId;
  const creditId = 'ref-' + codeHash.slice(0, 24);
  /* Heal partial failures (3.24): a replay of the same claim
     writes any missing by/device/credit records instead of
     leaving the referral half-done. */
  const ensureRecords = async () => {
    const by = await kvGetJson(kv, byKey);
    if (!by)
      await kv.put(byKey, JSON.stringify({
        inviterId: r.inviterId, codeHash, at: nowMs,
      }));
    const dev = await kvGetJson(kv, devKey);
    if (!dev)
      await kv.put(devKey, JSON.stringify({
        newId: r.newId, at: nowMs,
      }));
    const list0 = await kvGetJson(kv, creditKey);
    const list = Array.isArray(list0) ? list0 : [];
    const existing = list.find((c) => c && c.creditId === creditId);
    if (!existing) {
      list.push({
        creditId, amount: REFERRAL_INVITER_GELD,
        at: nowMs, applied: false, redeemedBy: r.newId,
      });
      await kv.put(creditKey,
        JSON.stringify(list.slice(-MAX_REFERRAL_CREDITS)));
    } else if (!existing.redeemedBy) {
      existing.redeemedBy = r.newId;
      await kv.put(creditKey, JSON.stringify(list));
    }
  };
  if (code.redeemedBy) {
    if (code.redeemedBy === r.newId) {
      await ensureRecords();
      return json({
        ok: true, duplicate: true,
        friendGeld: code.friendAck ? 0 : REFERRAL_FRIEND_GELD,
        inviterGeld: REFERRAL_INVITER_GELD,
      });
    }
    return referralReject('already-redeemed');
  }
  const byExisting = await kvGetJson(kv, byKey);
  if (byExisting &&
      !(byExisting.codeHash === codeHash &&
        byExisting.inviterId === r.inviterId))
    return referralReject('already-referred');
  if (deviceHash && code.deviceHash &&
      deviceHash === code.deviceHash) {
    await logAnomalies(kv, [anomaly(nowMs, 'referral-gleiches-geraet',
      'online', r.newId, 'Gleiches Geraet wie Werber')]);
    return referralReject('same-device');
  }
  const devExisting = await kvGetJson(kv, devKey);
  if (devExisting && devExisting.newId !== r.newId)
    return referralReject('device-used');
  const oldCredits0 = await kvGetJson(kv, creditKey);
  const earnedFriends = Array.isArray(oldCredits0)
    ? oldCredits0.filter((c) => c &&
        c.amount === REFERRAL_INVITER_GELD).length : 0;
  const alreadyCounted = Array.isArray(oldCredits0) &&
    oldCredits0.some((c) => c && c.creditId === creditId);
  if (earnedFriends >= REFERRAL_MAX_FRIENDS && !alreadyCounted)
    return referralReject('referral-cap');
  code.redeemedBy = r.newId;
  code.redeemedAt = nowMs;
  code.creditId = creditId;
  await kv.put(key, JSON.stringify(code));
  await ensureRecords();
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
      redeemedBy: c.redeemedBy || null,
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
  if (!(await referralDeviceOk(kv, r.id, r.deviceToken, nowMs,
      'Werbe-Bestaetigung')))
    return json({ ok: false, deviceRequired: true,
      error: 'geraet nicht gekoppelt' }, 403);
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


/* Neutral online tournaments (3.31): the server/system is the
   tournament director. No player hosts: registration, start
   (full = automatic, otherwise every registered player has
   the same start button), seating order and the payout record
   are neutral on the server. The technical referee device is
   chosen by the server at random from the registered players
   and has no host rights (no kick, no exclusive start). If the
   server is unreachable, no neutral tournament starts - there
   is no secret player host fallback. */
const TOURNEY_TTL_SECONDS = 86400;
function tourneyView(rec) {
  return {
    tourneyId: rec.tourneyId, stake: rec.stake,
    variant: rec.variant, botsFill: !!rec.botsFill,
    tableLook: rec.tableLook, deckLook: rec.deckLook,
    status: rec.status, players: rec.players,
    refereeId: rec.refereeId || null,
    mode: rec.mode || 'tourney', slotKey: rec.slotKey || null,
    startedAt: rec.startedAt || 0, createdAt: rec.createdAt,
    results: rec.results || null, neutral: true,
  };
}
async function tourneyAuth(kv, r, nowMs, what) {
  if (!validId(r.id)) return { error: bad('id ungueltig') };
  const idHash = normHash(r.idHash);
  if (!idHash) return { error: bad('idHash ungueltig') };
  const player = await referralPlayerOk(kv, r.id, idHash);
  if (player === null)
    return { error: json({ ok: false, reason: 'erst-sync' }, 409) };
  if (player === false)
    return { error: bad('idHash passt nicht', 403) };
  const dev = await deviceCheck(kv, r.id, r.deviceToken);
  if (dev.bound && !dev.allowed) {
    await logAnomalies(kv, [anomaly(nowMs,
      'geraet-nicht-gekoppelt', 'online', r.id,
      what + ' ohne gekoppeltes Geraet abgelehnt')]);
    return { error: json({ ok: false, deviceRequired: true,
      error: 'geraet nicht gekoppelt' }, 403) };
  }
  if (dev.bind) await deviceBind(kv, r.id, dev.tokenHash, nowMs);
  return { dev };
}
async function tourneyIndexUpdate(kv, tourneyId, keep) {
  const idx = await kvGetJson(kv, 'tourneys:open');
  let list = Array.isArray(idx) ? idx.filter(
    (x) => typeof x === 'string') : [];
  const had = list.includes(tourneyId);
  if (keep && !had) list.push(tourneyId);
  if (!keep) list = list.filter((x) => x !== tourneyId);
  list = list.slice(-50);
  if (keep !== had || list.length !== (Array.isArray(idx) ? idx.length : 0))
    await kv.put('tourneys:open', JSON.stringify(list));
}
function cleanTourneyPlayer(r) {
  return {
    id: r.id, name: cleanName(r.name) || 'Spieler',
    avatarId: Number.isInteger(r.avatarId)
      ? Math.max(-1, Math.min(599, r.avatarId)) : 0,
    xp: intIn(r.xp, 0, MAX_XP) ? r.xp : 0,
  };
}
async function handleTourneyCreate(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!intIn(r.stake, 10, MAX_GELD)) return bad('stake ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const auth = await tourneyAuth(kv, r, nowMs, 'Turnier-Anmeldung');
  if (auth.error) return auth.error;
  const tourneyId = 'tn-' + nowMs.toString(36) + '-' +
    Math.random().toString(36).slice(2, 10);
  const rec = {
    tourneyId, stake: r.stake,
    mode: r.mode === 'cash' ? 'cash' : 'tourney',
    slotKey: token(r.slotKey) ? r.slotKey : null,
    variant: r.variant === 'omaha' ? 'omaha' : 'holdem',
    botsFill: r.botsFill !== false,
    tableLook: intIn(r.tableLook, 0, 100) ? r.tableLook : 0,
    deckLook: intIn(r.deckLook, 0, 200) ? r.deckLook : 0,
    status: 'open', players: [cleanTourneyPlayer(r)],
    refereeId: null, createdAt: nowMs, startedAt: 0,
    results: null,
  };
  await kv.put('tourney:' + tourneyId, JSON.stringify(rec),
    { expirationTtl: TOURNEY_TTL_SECONDS });
  await tourneyIndexUpdate(kv, tourneyId, true);
  return json({ ok: true, tourney: tourneyView(rec) });
}
async function handleTourneyJoin(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!token(r.tourneyId)) return bad('tourneyId ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const auth = await tourneyAuth(kv, r, nowMs, 'Turnier-Anmeldung');
  if (auth.error) return auth.error;
  const key = 'tourney:' + r.tourneyId;
  const rec = await kvGetJson(kv, key);
  if (!rec) return bad('Turnier nicht gefunden', 404);
  if (rec.status !== 'open')
    return json({ ok: false, reason: 'tourney-running',
      tourney: tourneyView(rec) }, 409);
  if (!rec.players.some((p) => p.id === r.id)) {
    if (rec.players.length >= 6)
      return json({ ok: false, reason: 'tourney-full',
        tourney: tourneyView(rec) }, 409);
    rec.players.push(cleanTourneyPlayer(r));
    await kv.put(key, JSON.stringify(rec),
      { expirationTtl: TOURNEY_TTL_SECONDS });
  }
  return json({ ok: true, full: rec.players.length >= 6,
    tourney: tourneyView(rec) });
}
async function handleTourneyOpenJoin(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!token(r.slotKey)) return bad('slotKey ungueltig');
  if (!intIn(r.stake, 10, MAX_GELD)) return bad('stake ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const auth = await tourneyAuth(kv, r, nowMs, 'Offener-Tisch-Anmeldung');
  if (auth.error) return auth.error;
  const mode = r.mode === 'cash' ? 'cash' : 'tourney';
  const idx = await kvGetJson(kv, 'tourneys:open');
  const ids = Array.isArray(idx) ? idx.slice(-50) : [];
  for (const id of ids) {
    const rec = await kvGetJson(kv, 'tourney:' + id);
    if (rec && rec.status === 'open' && rec.slotKey === r.slotKey &&
        rec.players.length < 6) {
      // 3.35: one stable slot per open table in total; mode
      // (normal/tournament) is chosen at registration. 3.33: the first
      // registration set game type/stake. A different choice is
      // refused honestly (no player added, nothing charged by
      // the app) instead of silently seating at another stake.
      const wantVariant = r.variant === 'omaha' ? 'omaha' : 'holdem';
      if (rec.mode !== mode || rec.stake !== r.stake ||
          rec.variant !== wantVariant) {
        return json({ ok: false, reason: 'slot-settings',
          tourney: tourneyView(rec) }, 409);
      }
      if (!rec.players.some((p) => p.id === r.id)) {
        rec.players.push(cleanTourneyPlayer(r));
        await kv.put('tourney:' + id, JSON.stringify(rec),
          { expirationTtl: TOURNEY_TTL_SECONDS });
      }
      return json({ ok: true, full: rec.players.length >= 6,
        tourney: tourneyView(rec) });
    }
  }
  const tourneyId = 'tn-' + nowMs.toString(36) + '-' +
    Math.random().toString(36).slice(2, 10);
  const rec = {
    tourneyId, stake: r.stake, mode, slotKey: r.slotKey,
    variant: r.variant === 'omaha' ? 'omaha' : 'holdem',
    botsFill: true,
    tableLook: intIn(r.tableLook, 0, 100) ? r.tableLook : 0,
    deckLook: intIn(r.deckLook, 0, 200) ? r.deckLook : 0,
    status: 'open', players: [cleanTourneyPlayer(r)],
    refereeId: null, createdAt: nowMs, startedAt: 0,
    results: null,
  };
  await kv.put('tourney:' + tourneyId, JSON.stringify(rec),
    { expirationTtl: TOURNEY_TTL_SECONDS });
  await tourneyIndexUpdate(kv, tourneyId, true);
  return json({ ok: true, full: false, tourney: tourneyView(rec) });
}
async function handleTourneyList(kv) {
  const idx = await kvGetJson(kv, 'tourneys:open');
  const ids = Array.isArray(idx) ? idx.slice(-50) : [];
  const rows = [];
  for (const id of ids) {
    const rec = await kvGetJson(kv, 'tourney:' + id);
    if (rec && rec.status === 'open') rows.push(tourneyView(rec));
  }
  return json({ ok: true, tourneys: rows });
}
async function handleTourneyStatus(url, kv) {
  const tourneyId = token(url.searchParams.get('tourneyId') || '');
  if (!tourneyId) return bad('tourneyId ungueltig');
  const rec = await kvGetJson(kv, 'tourney:' + tourneyId);
  if (!rec) return bad('Turnier nicht gefunden', 404);
  return json({ ok: true, tourney: tourneyView(rec) });
}
async function handleTourneyStart(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!token(r.tourneyId)) return bad('tourneyId ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const auth = await tourneyAuth(kv, r, nowMs, 'Turnier-Start');
  if (auth.error) return auth.error;
  const key = 'tourney:' + r.tourneyId;
  const rec = await kvGetJson(kv, key);
  if (!rec) return bad('Turnier nicht gefunden', 404);
  if (!rec.players.some((p) => p.id === r.id))
    return json({ ok: false, reason: 'not-registered' }, 403);
  if (rec.status === 'running')
    return json({ ok: true, duplicate: true,
      tourney: tourneyView(rec) });
  if (rec.status !== 'open')
    return json({ ok: false, reason: 'tourney-finished' }, 409);
  const humans = rec.players.length;
  if (humans < 2 && !rec.botsFill)
    return json({ ok: false, reason: 'too-few-players',
      tourney: tourneyView(rec) }, 409);
  if (humans < 1)
    return json({ ok: false, reason: 'too-few-players' }, 409);
  rec.status = 'running';
  rec.startedAt = nowMs;
  /* Technical referee chosen neutrally by the server, never
     automatically the creator and without host rights. */
  rec.refereeId = rec.players[
    Math.floor(Math.random() * rec.players.length)].id;
  await kv.put(key, JSON.stringify(rec),
    { expirationTtl: TOURNEY_TTL_SECONDS });
  await tourneyIndexUpdate(kv, r.tourneyId, false);
  return json({ ok: true, tourney: tourneyView(rec) });
}
async function handleTourneyLeave(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!token(r.tourneyId)) return bad('tourneyId ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  const auth = await tourneyAuth(kv, r, nowMs, 'Turnier-Abmeldung');
  if (auth.error) return auth.error;
  const key = 'tourney:' + r.tourneyId;
  const rec = await kvGetJson(kv, key);
  if (!rec) return bad('Turnier nicht gefunden', 404);
  if (rec.status === 'open') {
    rec.players = rec.players.filter((p) => p.id !== r.id);
    await kv.put(key, JSON.stringify(rec),
      { expirationTtl: TOURNEY_TTL_SECONDS });
    if (!rec.players.length)
      await tourneyIndexUpdate(kv, r.tourneyId, false);
  }
  return json({ ok: true, tourney: tourneyView(rec) });
}
async function handleTourneyFinish(request, kv, nowMs) {
  const { body: r, error } = await readJsonBody(request, MAX_HAND_BODY);
  if (error) return error;
  if (!token(r.tourneyId)) return bad('tourneyId ungueltig');
  if (!validTs(r.ts, nowMs)) return bad('ts ungueltig');
  if (!token(r.msgId)) return bad('msgId ungueltig');
  if (!Array.isArray(r.results) || r.results.length < 2 ||
      r.results.length > 6) return bad('results ungueltig');
  const auth = await tourneyAuth(kv, r, nowMs, 'Turnier-Ergebnis');
  if (auth.error) return auth.error;
  const key = 'tourney:' + r.tourneyId;
  const rec = await kvGetJson(kv, key);
  if (!rec) return bad('Turnier nicht gefunden', 404);
  if (!rec.players.some((p) => p.id === r.id))
    return json({ ok: false, reason: 'not-registered' }, 403);
  if (rec.mode === 'cash')
    return json({ ok: false, reason: 'cash-table' }, 409);
  if (rec.status === 'finished')
    return json({ ok: true, duplicate: true,
      tourney: tourneyView(rec) });
  const results = r.results.map((x) => ({
    id: String((x && x.id) || ''),
    place: Number.isInteger(x && x.place) ? x.place : 0,
    payout: Number.isInteger(x && x.payout) ? x.payout : -1,
    xp: Number.isInteger(x && x.xp) ? x.xp : 0,
  }));
  const starters = rec.botsFill ? 6 : rec.players.length;
  const prizePot = rec.stake * starters;
  const payoutSum = results.reduce((a, x) => a + x.payout, 0);
  const places = results.map((x) => x.place).sort((a, b) => a - b);
  const placesOk = places.every((v, i) => v === i + 1);
  if (!placesOk || payoutSum !== prizePot ||
      results.some((x) => x.payout < 0 || x.xp < 0 || x.xp > 1000)) {
    await logAnomalies(kv, [anomaly(nowMs, 'turnier-preise',
      'online', r.id, 'Preis-Summe ' + payoutSum +
      ' gegen Preis-Pot ' + prizePot + ' abgelehnt')]);
    return json({ ok: false, reason: 'payout-mismatch',
      prizePot }, 409);
  }
  rec.status = 'finished';
  rec.results = results;
  rec.finishedAt = nowMs;
  await kv.put(key, JSON.stringify(rec),
    { expirationTtl: TOURNEY_TTL_SECONDS });
  await tourneyIndexUpdate(kv, r.tourneyId, false);
  return json({ ok: true, tourney: tourneyView(rec) });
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
  if (!intIn(r.epoch, 0, MAX_EPOCH)) return bad('epoch unplausibel');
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

  if (prev && r.epoch > prev.epoch + 1) {
    await logAnomalies(kv, [anomaly(nowMs, 'host-epoche', 'online',
      r.newHostId, 'Host-Epoche springt ' + prev.epoch +
      '->' + r.epoch + ' abgelehnt')]);
    return view(prev, { stored: false, anomaly: 'host-epoche' });
  }
  if (prev && r.epoch === prev.epoch + 1 &&
      oldHostId !== prev.hostId) {
    await logAnomalies(kv, [anomaly(nowMs, 'host-vorgaenger',
      'online', r.newHostId, 'oldHost passt nicht zum ' +
      'gespeicherten Host')]);
    return view(prev, { stored: false, anomaly: 'host-vorgaenger' });
  }
  if (prev && r.epoch === prev.epoch && prev.oldHostId &&
      oldHostId && oldHostId !== prev.oldHostId) {
    await logAnomalies(kv, [anomaly(nowMs, 'host-vorgaenger',
      'online', r.newHostId, 'oldHost passt nicht zum ' +
      'Vorgaenger der Epoche')]);
    return view(prev, { stored: false, anomaly: 'host-vorgaenger' });
  }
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
    '/player-pull': 'POST', '/pair/create': 'POST',
    '/pair/claim': 'POST',
    '/tourney/create': 'POST', '/tourney/join': 'POST',
    '/tourney/list': 'GET', '/tourney/status': 'GET',
    '/tourney/start': 'POST', '/tourney/leave': 'POST',
    '/tourney/open-join': 'POST',
    '/tourney/finish': 'POST',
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
    if (path === '/player-pull')
      return await handlePlayerPull(request, kv, nowMs);
    if (path === '/pair/create')
      return await handlePairCreate(request, kv, nowMs);
    if (path === '/pair/claim')
      return await handlePairClaim(request, kv, nowMs);
    if (path === '/tourney/create')
      return await handleTourneyCreate(request, kv, nowMs);
    if (path === '/tourney/join')
      return await handleTourneyJoin(request, kv, nowMs);
    if (path === '/tourney/list')
      return await handleTourneyList(kv);
    if (path === '/tourney/status')
      return await handleTourneyStatus(url, kv);
    if (path === '/tourney/open-join')
      return await handleTourneyOpenJoin(request, kv, nowMs);
    if (path === '/tourney/start')
      return await handleTourneyStart(request, kv, nowMs);
    if (path === '/tourney/leave')
      return await handleTourneyLeave(request, kv, nowMs);
    if (path === '/tourney/finish')
      return await handleTourneyFinish(request, kv, nowMs);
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
