// Home Life Server-Schutz (FINAL 2026-12-28, NICHT deployt).
// Cloudflare Worker "home-life-schutz" + KV-Binding RANKING.
// URL-Vorschlag: https://home-life-schutz.steffenruediger68.workers.dev
//
// Home-Life-Highscores sind diskrete Minispiel-Ergebnisse
// (score/max je Spiel, HS_GAMES in index.html). Der Server:
//  1. Prueft jeden Eintrag: bekanntes Spiel, ganze Zahlen,
//     0 <= score <= max, max unter exaktem Spiel-Deckel
//     (gegen index.html 27.26 geprueft: suchen 25, memory 20,
//     simon 10, quiz 8, reaction/timing 20, dance 12,
//     rechnen/woerter/logik 6, sudoku 5, bingo 12,
//     viergewinnt/schiffe 100 bei Sieg; leben = Alter in Tagen,
//     quizfragen = kumulative richtige Antworten, beide wachsen),
//     Zeit-Plausibilitaet bei Zeit-Spielen, Zeitfenster
//     (Backfill bis 400 Tage), Nonce-Replay-Schutz,
//     Rate-Limit im Isolate, Pruefsumme.
//  2. Behaelt je Spieler nur den besten Eintrag je Spiel
//     (wie hsCompare: mehr Punkte, bei Zeit-Spielen kuerzere Zeit).
//  3. Rechnet das globale Scoreboard serverseitig wie
//     globalScoreboard(): Summe der Bestwerte je Spiel,
//     "leben" zaehlt nicht mit. Keine Spieler-IDs in der
//     oeffentlichen Liste, nur ein Hash fuer die "Du"-Markierung.
//  4. KV sparsam: geschrieben wird nur bei neuem Bestwert
//     (Nonce + Spieler-Datensatz). Kein Bestwert = kein
//     KV-Schreibzugriff, Antwort 200 best:false.
// Ehrliche Grenze: Pruefsumme steht in der App, kein Geheimnis.
// Ein entschlossener Angreifer kann plausible Eintraege faelschen,
// aber nicht mehr per retained MQTT-Paket beliebige Gesamtstaende
// setzen. MQTT-Paket bleibt Anzeige/Rueckfall, Server-Liste nur
// wenn Eintraege da sind. Inkognito/Gast sendet nichts
// (Client-Pflicht, im Client 27.27 eingebaut).
const SALT = ['hl', 'srv', '2026', 'pil', 'ot'].join('-');
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
// HS_GAMES ohne "scoreboard" (das ist die Liste selbst).
// Deckel = groesstes echtes max je Spiel in index.html 27.26.
export const GAME_MAX_CAP = {
  leben: 365, suchen: 25, memory: 20, simon: 10,
  quiz: 8, reaction: 20, timing: 20, dance: 12,
  rechnen: 6, woerter: 6, logik: 6, sudoku: 5,
  bingo: 12, quizfragen: 100000,
  viergewinnt: 100, schiffe: 100};
const TIME_GAMES = {quiz: true, rechnen: true, dance: true,
  woerter: true}; // HS_TIME_GAMES
export function signEntry(r) {
  return checksum([r.player, r.game, r.score, r.max,
    r.timeMs == null ? '' : r.timeMs, r.date, r.entryId,
    r.nonce].join('|'));
}
export function validateEntry(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Eintrag';
  if (!/^[A-Za-z0-9-]{4,40}$/.test(String(r.player || '')))
    return 'Spieler ungültig';
  if (!(r.game in GAME_MAX_CAP)) return 'Spiel ungültig';
  if (!(Number.isInteger(r.score) && r.score >= 0))
    return 'Punkte unplausibel';
  if (!(Number.isInteger(r.max) && r.max > 0 &&
      r.max <= GAME_MAX_CAP[r.game]))
    return 'Max unplausibel';
  if (r.score > r.max) return 'Punkte über Max';
  if (r.timeMs != null) {
    if (!(Number.isInteger(r.timeMs) && r.timeMs >= 100 &&
        r.timeMs <= 3600000))
      return 'Zeit unplausibel';
    // Zeit-Spiele: mindestens 300 ms je Punkt, sonst ist die
    // Zeit gefaelscht (echte Spiele dauern Sekunden).
    if (TIME_GAMES[r.game] && r.score > 0 &&
        r.timeMs < r.score * 300)
      return 'Zeit zu schnell';
  }
  // Eintragsdatum: Backfill der eigenen Bestwerte beim ersten
  // Start der neuen Version darf alt sein (bis 400 Tage),
  // Zukunft hoechstens 10 Minuten (Uhren-Toleranz).
  if (!Number.isInteger(r.date) ||
      r.date > nowMs + 10 * 60 * 1000 ||
      nowMs - r.date > 400 * 24 * 3600 * 1000)
    return 'Datum unplausibel';
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(String(r.entryId || '')))
    return 'Eintrags-ID ungültig';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if (r.sig !== signEntry(r)) return 'Prüfsumme falsch';
  return '';
}
function better(a, b, game) {
  // Wie hsCompare: mehr Punkte gewinnt, bei Zeit-Spielen und
  // Gleichstand die kuerzere Zeit. Eintrag ohne Zeit steht
  // hinter gleicher Punktzahl mit Zeit.
  if (!b) return true;
  if (a.score !== b.score) return a.score > b.score;
  if (TIME_GAMES[game]) {
    if (a.timeMs && b.timeMs) return a.timeMs < b.timeMs;
    if (a.timeMs && !b.timeMs) return true;
  }
  return false;
}
function cleanText(v, fallback) {
  return String(v || fallback || '')
    .replace(/[<>&"']/g, '').slice(0, 24) || fallback || '';
}
function json(obj, status, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS'},
      extraHeaders || {})});
}
const rateBuckets = new Map();
function rateOk(key, limit, nowMs) {
  const minute = Math.floor(nowMs / 60000);
  const k = key + ':' + minute;
  const n = (rateBuckets.get(k) || 0) + 1;
  rateBuckets.set(k, n);
  if (rateBuckets.size > 10000) rateBuckets.clear();
  return n <= limit;
}
export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return json({ok: true});
  const kv = env.RANKING;
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ok: true, service: 'home-life-schutz',
      version: 2, multiplayer: true});
  if (url.pathname === '/ranking' && request.method === 'GET') {
    const list = await kv.list({prefix: 'player:'});
    const entries = [];
    for (const k of list.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      let p;
      try { p = JSON.parse(raw); } catch (e) { continue; }
      let points = 0;
      const best = {};
      for (const g of Object.keys(p.best || {})) {
        if (!(g in GAME_MAX_CAP)) continue;
        best[g] = p.best[g].score;
        if (g !== 'leben') points += p.best[g].score;
      }
      entries.push({
        // Kein rohes ID oeffentlich; Hash nur fuer "Du"-Markierung.
        playerHash: checksum('player|' +
          k.name.slice('player:'.length)),
        name: p.name, pet: p.pet, points,
        games: Object.keys(best)
          .filter(g => g !== 'leben').length,
        best, updated: p.updated});
    }
    entries.sort((a, b) => b.points - a.points);
    return json({ok: true, serverChecked: true,
      entries: entries.slice(0, 100)},
      200, {'cache-control': 'public, max-age=60'});
  }
  if (url.pathname === '/entry' && request.method === 'POST') {
    let r;
    try { r = await request.json(); } catch (e) {
      return json({ok: false, error: 'kein JSON'}, 400);
    }
    if (JSON.stringify(r).length > 4096)
      return json({ok: false, error: 'Eintrag zu groß'}, 400);
    const now = Date.now();
    const problem = validateEntry(r, now);
    if (problem) return json({ok: false, error: problem}, 400);
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (!rateOk('entry:' + r.player, 30, now) ||
        (ip && !rateOk('ip:' + ip, 120, now)))
      return json({ok: false, error: 'zu viele Einträge'}, 429);
    const key = 'player:' + r.player;
    const raw = await kv.get(key);
    const p = raw ? JSON.parse(raw)
      : {name: 'Spieler', pet: '', best: {}};
    const cand = {score: r.score, max: r.max,
      timeMs: r.timeMs == null ? null : r.timeMs, date: r.date};
    // Replay eines schon gezaehlten Eintrags -> 409.
    const nonceKey = 'nonce:' + r.nonce;
    if (await kv.get(nonceKey))
      return json({ok: false, error: 'Eintrag schon gezählt'}, 409);
    // KV sparsam: kein neuer Bestwert -> kein Schreibzugriff.
    // Replay eines solchen Eintrags ist harmlos (gleiche Antwort).
    if (!better(cand, p.best[r.game], r.game))
      return json({ok: true, counted: false, best: false});
    await kv.put(nonceKey, '1', {expirationTtl: 60 * 86400});
    p.name = cleanText(r.name, p.name || 'Spieler');
    if (r.pet) p.pet = cleanText(r.pet, p.pet);
    p.best[r.game] = cand;
    p.updated = now;
    await kv.put(key, JSON.stringify(p));
    return json({ok: true, counted: true, best: true});
  }

  // 27.54 Multiplayer parallel: Postfach je Empfaenger.
  if (url.pathname === '/mp/event' && request.method === 'POST') {
    let e; try { e = await request.json(); } catch (err) {
      return json({ok:false,error:'kein JSON'},400); }
    if (JSON.stringify(e).length > 8192)
      return json({ok:false,error:'Ereignis zu groß'},400);
    const now = Date.now();
    if (!['invite','invite-decline','result'].includes(e.kind) ||
        !/^[A-Za-z0-9._-]{1,80}$/.test(String(e.eventId||'')) ||
        !/^[A-Za-z0-9._-]{1,80}$/.test(String(e.fromPetId||'')) ||
        (e.kind!=='result' && !/^[A-Za-z0-9._-]{1,80}$/.test(String(e.toPetId||''))) ||
        !Number.isInteger(e.ts) || Math.abs(now-e.ts)>15*60000)
      return json({ok:false,error:'Ereignis unplausibel'},400);
    const pl=e.payload||{};
    const sig=checksum([e.eventId,e.kind,e.toPetId||'',e.fromPetId,e.ts,
      pl.inviteId||'',pl.game||'',pl.score==null?'':pl.score].join('|'));
    if (e.sig!==sig) return json({ok:false,error:'Prüfsumme falsch'},400);
    if (e.kind==='invite' && (!pl.code || !pl.expiresAt ||
        pl.expiresAt<now || pl.expiresAt>now+15*60000))
      return json({ok:false,error:'Einladung abgelaufen'},400);
    if (e.kind==='result' && (!(pl.game in GAME_MAX_CAP) ||
        !Number.isInteger(pl.score) || pl.score<0 ||
        pl.score>GAME_MAX_CAP[pl.game]))
      return json({ok:false,error:'Ergebnis über Deckel'},400);
    const ip=request.headers.get('cf-connecting-ip')||'';
    if (!rateOk('mp:'+e.fromPetId,60,now)||(ip&&!rateOk('mpip:'+ip,240,now)))
      return json({ok:false,error:'zu viele Ereignisse'},429);
    const key=e.kind==='result' ? 'mp-result:'+e.eventId
      : 'mp:'+e.toPetId+':'+e.eventId;
    if (await kv.get(key))
      return json({ok:false,error:'Ereignis schon gezählt'},409);
    await kv.put(key,JSON.stringify(e),
      {expirationTtl:e.kind==='result'?90*86400:900});
    return json({ok:true,counted:true});
  }
  if (url.pathname === '/mp/inbox' && request.method === 'GET') {
    const petId=url.searchParams.get('petId')||'';
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(petId))
      return json({ok:false,error:'petId ungültig'},400);
    const list=await kv.list({prefix:'mp:'+petId+':'});
    const events=[];
    for (const k of list.keys.slice(0,20)) {
      const raw=await kv.get(k.name); if(!raw)continue;
      try{events.push(JSON.parse(raw));}catch(err){}
    }
    return json({ok:true,events});
  }
  if (url.pathname === '/mp/ack' && request.method === 'POST') {
    let b; try{b=await request.json();}catch(err){
      return json({ok:false,error:'kein JSON'},400);}
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(String(b.petId||'')) ||
        !Array.isArray(b.eventIds))
      return json({ok:false,error:'Ack ungültig'},400);
    for (const id of b.eventIds.slice(0,20))
      if (/^[A-Za-z0-9._-]{1,80}$/.test(String(id)))
        await kv.delete('mp:'+b.petId+':'+id);
    return json({ok:true});
  }
  return json({ok: false, error: 'nicht gefunden'}, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
