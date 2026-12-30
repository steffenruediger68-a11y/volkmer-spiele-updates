// Kartellkönig Server-Schutz 3.17: Highscore + Multiplayer-Spiegel.
// MQTT bleibt Fallback/Vergleich; Server ist nie alleinige Abhängigkeit.
// Cloudflare Worker + KV-Binding RANKING, Muster wie ScanLegends.
// Worker-Name: kartellkoenig-schutz
// URL: https://kartellkoenig-schutz.steffenruediger68.workers.dev
//
// Warum Snapshot statt Einzelergebnis: Die Kartellkönig-Rangliste
// (Machtpunkte) ist ein Zustand aus einem langen Spielstand
// (Vermögen, Gebiete, Einfluss, Kartell, Kriege, Ruf), kein
// einzelnes Kampfergebnis. Der Server kann den Spielstand nicht
// nachspielen (offline, verschlüsseltes Autosave). Was er kann:
//  1. Die Punkte-Aufschlüsselung nachrechnen (powerPoints-Formel
//     aus game.js, Stand 2.99): gebiete=Gebiete*100 (max. 12
//     Stadtteile), vermoegen=floor(Geld/100), einfluss<=12000
//     (12 Stadtteile x max. 1000 Einfluss), kartell=Kartell*25,
//     kriege=Siege*50, ruf=Ruf, Punkte = Summe. Falsche Summe
//     oder widersprüchliche Teile zählen nicht (400).
//  2. Wachstum deckeln: Punkte dürfen gegenüber dem besten
//     bisher akzeptierten Stand nur zeitabhängig steigen
//     (429 = später erneut, Client-Queue behält den neuesten
//     Snapshot, kein Verlust). Sinken und Wieder-Erreichen des
//     bisherigen Beststands sind immer erlaubt.
//  3. Replay-Schutz ohne Extra-KV-Schreibzugriff: Nonce und
//     Snapshot-Zeit des letzten akzeptierten Snapshots stehen
//     im Spieler-Datensatz; gleiche Nonce oder älterer Stand
//     -> 409. Unveränderter Stand -> 200 ohne KV-Schreiben
//     (KV-Free-Rahmen: 1.000 Schreibzugriffe/Tag konto-weit).
//  4. Rate-Limit pro Isolate (Spieler + IP), kein KV dafür.
// Ehrliche Grenze: Die Prüfsumme steht in der App, kein Geheimnis.
// Ein entschlossener Angreifer kann plausible Snapshots fälschen,
// aber nicht mehr per MQTT-Presence beliebige Punkte setzen und
// nicht in einem Schritt auf Millionen springen. MQTT-Presence
// bleibt Anzeige/Rückfall, Server-Liste nur wenn Einträge da sind.
const SALT = ['kk', 'srv', '2026', 'pil', 'ot'].join('-');
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
const MAX_DISTRICTS = 12; // DISTRICTS in game.js (2.99)
const MAX_INFLUENCE = 12000; // 12 x 1000 (setOwnInfluence-Clamp)
function intIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
export function signSnapshot(r) {
  const p = r.parts || {};
  return checksum([r.player, r.points, p.gebiete, p.vermoegen,
    p.einfluss, p.kartell, p.kriege, p.ruf, r.districts,
    Math.floor(r.money), r.crew, r.wins, r.rep, r.ts,
    r.nonce].join('|'));
}
export function validateSnapshot(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Snapshot';
  // Echte Spiele-IDs: XXXX-XXXX (genId/isHumanOwnerId).
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(String(r.player || '')))
    return 'Spieler ungültig';
  if (!intIn(r.districts, 0, MAX_DISTRICTS))
    return 'Gebiete unplausibel';
  if (!(typeof r.money === 'number' && isFinite(r.money) &&
      r.money >= 0 && r.money <= 1e9))
    return 'Vermögen unplausibel';
  if (!intIn(r.crew, 1, 64)) return 'Kartellgröße unplausibel';
  if (!intIn(r.wins, 0, 100000)) return 'Siege unplausibel';
  if (!intIn(r.rep, 0, 1000000)) return 'Ruf unplausibel';
  const p = r.parts;
  if (!p || typeof p !== 'object') return 'Aufschlüsselung fehlt';
  // Formel exakt wie powerPoints() in game.js.
  if (p.gebiete !== r.districts * 100)
    return 'Punkte manipuliert: gebiete';
  if (p.vermoegen !== Math.floor(r.money / 100))
    return 'Punkte manipuliert: vermoegen';
  if (!intIn(p.einfluss, 0, MAX_INFLUENCE))
    return 'Punkte manipuliert: einfluss';
  if (p.kartell !== r.crew * 25)
    return 'Punkte manipuliert: kartell';
  if (p.kriege !== r.wins * 50)
    return 'Punkte manipuliert: kriege';
  if (p.ruf !== r.rep) return 'Punkte manipuliert: ruf';
  const sum = p.gebiete + p.vermoegen + p.einfluss + p.kartell +
    p.kriege + p.ruf;
  if (r.points !== sum) return 'Punkte manipuliert: summe';
  // Snapshot-Zeit: Offline-Queue darf aufholen (30 Tage),
  // höchstens 10 Minuten Zukunft (Uhren-Toleranz).
  if (!r.ts || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if (r.sig !== signSnapshot(r)) return 'Prüfsumme falsch';
  return '';
}
// Start-Deckel erster Snapshot: plausibler echter Bestand nach
// Wochen Spielzeit: Vermögen 2 Mio. € = 20.000 P., Einfluss
// bis 12.000, Ruf Schattenkaiser 8.000+, 150 Siege = 7.500,
// Gebiete/Kartell ca. 2.000 -> ehrlich bis ca. 50.000-70.000.
// 100.000 lässt Bestandsspieler sicher herein (kein Aussperren)
// und stoppt trotzdem den Millionen-Start. Vor Deploy echte
// Stände (Volkmer/Marcel) gegenprüfen; nur diese Konstante
// anpassen, falls nötig - nicht still im Client umgehen.
// Über Deckel = 429: Queue behält den Snapshot, nichts verloren.
export const FIRST_SNAPSHOT_MAX_POINTS = 100000;
// Erlaubtes Wachstum über den bisherigen Beststand: 1.000 Punkte
// sofort (ehrliche Verkaufssprünge), darüber zeitabhängig
// max(10.000, Beststand) Punkte pro Tag. Wichtig: kein fester
// Zuschlag je Snapshot, sonst wäre +10.000 alle paar Minuten
// möglich. Zu schnelles ehrliches Wachstum wird nur verzögert
// (429), mit verstrichener Zeit wird derselbe Stand plausibel.
export function growthAllowed(prev, r, nowMs) {
  if (!prev) return r.points <= FIRST_SNAPSHOT_MAX_POINTS;
  const best = Math.max(prev.points || 0, prev.maxPoints || 0);
  if (r.points <= best) return true;
  const days = Math.max(0, (nowMs - (prev.updated || nowMs)) /
    86400000);
  const allowance = 1000 + Math.max(10000, best) * days;
  return r.points - best <= allowance;
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS'}});
}
// Rate-Limit best-effort pro Isolate (wie Autosave-Worker),
// spart KV-Schreibzugriffe im Free-Rahmen.
const rateBuckets = new Map();
function rateOk(key, limit, nowMs) {
  const minute = Math.floor(nowMs / 60000);
  const k = key + ':' + minute;
  const n = (rateBuckets.get(k) || 0) + 1;
  rateBuckets.set(k, n);
  if (rateBuckets.size > 10000) rateBuckets.clear();
  return n <= limit;
}
// Rangliste 60 s im Isolate cachen (KV-Lesezugriffe sparen).
let rankingCache = {at: 0, body: null};

// ---------- Multiplayer-Spiegel 3.17 ----------
// Wichtige Züge/Einladungen/Ergebnisse/Personal werden parallel
// zu MQTT gespiegelt. Kein Brief/E-Mail/Anruf/Chat-Text, keine
// Passwörter. Gleiche mid mit anderem Inhalt wird nie still
// überschrieben, sondern als Auffälligkeit protokolliert.
export const EVENT_TYPES = new Set([
  'invite','invite-accepted','invite-declined','join-request',
  'join-request-cancelled','join-accepted','join-declined',
  'alliance-request','alliance-accepted','alliance-declined',
  'alliance-ended','alliance-help','alliance-help-given',
  'attack','attack-alert','tour-attack','tour-attack-result',
  'human-action','human-result','joint-request','joint-result',
  'crew-left','crew-betrayed','crew-betray-result',
  'crew-dissolved','crew-kicked','kicked','crew-tax',
  'crew-tax-rate','crew-member-update','crew-career',
  'crew-job-offer','crew-job-answer','crew-job-progress',
  'crew-job-submit','crew-job-decision','crew-defense',
  'mission-claim','mission-result','player-death',
  'crew-successor','promote','ware']);
const ID_RE=/^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
export function stableStringify(v){
  if(v===null||typeof v!=='object') return JSON.stringify(v);
  if(Array.isArray(v)) return '['+v.map(stableStringify).join(',')+']';
  return '{'+Object.keys(v).sort().map(k=>
    JSON.stringify(k)+':'+stableStringify(v[k])).join(',')+'}';
}
export function signEvent(e){
  const c={...e}; delete c.sig; delete c.serverTs; delete c.hash;
  return checksum(stableStringify(c));
}
function cleanValue(v,depth){
  if(depth>5) return null;
  if(typeof v==='string') return v.replace(/[\u0000-\u001f]/g,'').slice(0,1000);
  if(typeof v==='number') return isFinite(v)?v:null;
  if(typeof v==='boolean'||v===null) return v;
  if(Array.isArray(v)) return v.slice(0,64).map(x=>cleanValue(x,depth+1));
  if(v&&typeof v==='object'){
    const o={};
    for(const k of Object.keys(v).slice(0,80)){
      if(['audio','password','passwort','token','secret'].includes(k.toLowerCase())) continue;
      o[k.slice(0,60)]=cleanValue(v[k],depth+1);
    }
    return o;
  }
  return null;
}
export function validateEvent(raw,nowMs){
  if(!raw||typeof raw!=='object') return {error:'kein Ereignis'};
  const e=cleanValue(raw,0);
  if(!EVENT_TYPES.has(e.type)) return {error:'Typ nicht erlaubt',event:e};
  if(!ID_RE.test(String(e.from||''))||!ID_RE.test(String(e.to||'')))
    return {error:'Spieler ungültig',event:e};
  if(e.from===e.to) return {error:'Absender gleich Empfänger',event:e};
  if(!/^[A-Za-z0-9._-]{6,100}$/.test(String(e.mid||'')))
    return {error:'mid ungültig',event:e};
  if(!e.ts||e.ts>nowMs+10*60*1000||nowMs-e.ts>30*86400000)
    return {error:'Zeit unplausibel',event:e};
  // Unmögliche/Millionen-Werte in Ergebnis-/Geld-Feldern.
  const caps={money:10000000,loot:1000000,amount:1000000,bonus:10000,
    contribution:10000000,power:10000,points:200000,tax:40,
    wareTier:10,tier:10,delta:1000000,cost:1000000};
  for(const [k,max] of Object.entries(caps)){
    if(e[k]!=null&&(!(typeof e[k]==='number')||e[k]<-max||e[k]>max))
      return {error:'Wert unplausibel: '+k,event:e};
  }
  if(e.sig!==signEvent(e)) return {error:'Prüfsumme falsch',event:e};
  e.hash=checksum(stableStringify({...e,sig:undefined}));
  return {event:e};
}
async function logAnomaly(kv,actor,kind,detail,nowMs){
  const id=checksum(actor+'|'+kind+'|'+detail).replace('.','-');
  const key='anomaly:'+actor+':'+id;
  const old=await kv.get(key);
  if(old) return JSON.parse(old);
  const rec={actor,kind,detail:String(detail).slice(0,240),ts:nowMs};
  await kv.put(key,JSON.stringify(rec),{expirationTtl:30*86400});
  return rec;
}
async function handleEventsPost(request,kv,now){
  const len=Number(request.headers.get('content-length')||0);
  if(len>65536) return json({ok:false,error:'zu groß'},413);
  let body; try{body=await request.json();}catch(e){
    return json({ok:false,error:'kein JSON'},400);}
  const player=String(body.player||'');
  if(!ID_RE.test(player)||!Array.isArray(body.events)||
      body.events.length<1||body.events.length>20)
    return json({ok:false,error:'Ereignisse ungültig'},400);
  if(!rateOk('events:'+player,30,now))
    return json({ok:false,error:'zu viele Ereignisse'},429);
  const ip=request.headers.get('cf-connecting-ip')||'';
  if(ip&&!rateOk('ip:'+ip,120,now))
    return json({ok:false,error:'zu viele Anfragen'},429);
  const results=[],anomalies=[];
  for(const raw of body.events){
    const v=validateEvent(raw,now),e=v.event||{};
    if(v.error){
      const a=await logAnomaly(kv,player,'ungueltig',
        (e.type||'?')+' '+(e.mid||'?')+': '+v.error,now);
      anomalies.push(a);results.push({mid:e.mid||'',status:'rejected',error:v.error});continue;
    }
    if(e.from!==player){
      const a=await logAnomaly(kv,player,'absender-widerspruch',
        e.mid+': from '+e.from,now);
      anomalies.push(a);results.push({mid:e.mid,status:'rejected',error:'Absender Widerspruch'});continue;
    }
    const key='event:'+e.to+':'+e.mid;
    const oldRaw=await kv.get(key);
    if(oldRaw){
      const old=JSON.parse(oldRaw);
      if(old.hash===e.hash){results.push({mid:e.mid,status:'duplicate'});continue;}
      const a=await logAnomaly(kv,player,'mid-widerspruch',
        e.mid+': gleicher Vorgang, anderer Inhalt',now);
      anomalies.push(a);results.push({mid:e.mid,status:'conflict',error:'gleiche mid, anderer Inhalt'});continue;
    }
    e.serverTs=now;
    await kv.put(key,JSON.stringify(e),{expirationTtl:14*86400});
    results.push({mid:e.mid,status:'stored'});
  }
  return json({ok:true,results,anomalies});
}
async function handleEventsGet(url,kv){
  const player=url.searchParams.get('player')||'';
  const since=Number(url.searchParams.get('since')||0);
  if(!ID_RE.test(player)) return json({ok:false,error:'Spieler ungültig'},400);
  const list=await kv.list({prefix:'event:'+player+':'});
  const events=[];
  for(const k of list.keys.slice(-200)){
    const raw=await kv.get(k.name); if(!raw) continue;
    try{const e=JSON.parse(raw); if((e.serverTs||e.ts)>since) events.push(e);}catch(err){}
  }
  events.sort((a,b)=>(a.serverTs||a.ts)-(b.serverTs||b.ts));
  return json({ok:true,events:events.slice(-100),serverTs:Date.now()});
}
export function rosterHash(r){
  const c={...r};delete c.eventId;delete c.updatedAt;delete c.sig;delete c.hash;delete c.serverTs;
  return checksum(stableStringify(c));
}
async function handleRosterPost(request,kv,now){
  const len=Number(request.headers.get('content-length')||0);
  if(len>65536) return json({ok:false,error:'zu groß'},413);
  let body;try{body=await request.json();}catch(e){return json({ok:false,error:'kein JSON'},400);}
  const player=String(body.player||''),r=cleanValue(body.roster||{},0);
  if(!ID_RE.test(player)||r.type!=='crew-roster'||!ID_RE.test(String(r.bossId||''))||
      !Array.isArray(r.members)||r.members.length>64)
    return json({ok:false,error:'Roster ungültig'},400);
  const senderOk=player===r.bossId||r.members.some(m=>m.id===player&&m.role==='Rechte Hand');
  if(!senderOk){
    const a=await logAnomaly(kv,player,'roster-absender',String(r.bossId),now);
    return json({ok:false,error:'Roster-Absender nicht berechtigt',anomalies:[a]},403);
  }
  if(r.members.some(m=>!ID_RE.test(String(m.id||''))||m.id===r.bossId)||
      new Set(r.members.map(m=>m.id)).size!==r.members.length){
    const a=await logAnomaly(kv,player,'roster-widerspruch','Mitglieder doppelt/ungültig',now);
    return json({ok:false,error:'Roster widersprüchlich',anomalies:[a]},422);
  }
  r.hash=rosterHash(r);
  const key='roster:'+r.bossId,oldRaw=await kv.get(key);
  if(oldRaw){
    const old=JSON.parse(oldRaw);
    if(old.hash===r.hash) return json({ok:true,status:'duplicate'});
    if((r.updatedAt||0)<=(old.updatedAt||0)){
      const a=await logAnomaly(kv,player,'roster-alt',
        r.bossId+': älteres Roster nicht überschrieben',now);
      return json({ok:true,status:'stale',anomalies:[a]});
    }
  }
  r.serverTs=now;
  await kv.put(key,JSON.stringify(r),{expirationTtl:30*86400});
  return json({ok:true,status:'stored'});
}
async function handleRosterGet(url,kv){
  const boss=url.searchParams.get('boss')||'';
  if(!ID_RE.test(boss)) return json({ok:false,error:'Boss ungültig'},400);
  const raw=await kv.get('roster:'+boss);
  return json({ok:true,roster:raw?JSON.parse(raw):null});
}
async function handleAnomaliesGet(url,kv){
  const player=url.searchParams.get('player')||'';
  if(!ID_RE.test(player)) return json({ok:false,error:'Spieler ungültig'},400);
  const list=await kv.list({prefix:'anomaly:'+player+':'});
  const anomalies=[];
  for(const k of list.keys.slice(-50)){
    const raw=await kv.get(k.name); if(raw) anomalies.push(JSON.parse(raw));
  }
  anomalies.sort((a,b)=>b.ts-a.ts);
  return json({ok:true,anomalies});
}

export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return json({ok: true});
  const kv = env && env.RANKING;
  if (!kv) return json({ok: false,
    error: 'KV-Binding RANKING fehlt'}, 500);
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ok: true, service: 'kartellkoenig-schutz',
      kv: true, features: ['ranking','events','roster','anomalies']});
  if (url.pathname === '/events' && request.method === 'POST')
    return handleEventsPost(request, kv, Date.now());
  if (url.pathname === '/events' && request.method === 'GET')
    return handleEventsGet(url, kv);
  if (url.pathname === '/roster' && request.method === 'POST')
    return handleRosterPost(request, kv, Date.now());
  if (url.pathname === '/roster' && request.method === 'GET')
    return handleRosterGet(url, kv);
  if (url.pathname === '/anomalies' && request.method === 'GET')
    return handleAnomaliesGet(url, kv);
  if (url.pathname === '/ranking' && request.method === 'GET') {
    const now = Date.now();
    if (rankingCache.body && now - rankingCache.at < 60000)
      return json(rankingCache.body);
    const list = await kv.list({prefix: 'player:'});
    const entries = [];
    for (const k of list.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      let p;
      try { p = JSON.parse(raw); } catch (e) { continue; }
      entries.push({player: k.name.slice(7), name: p.name,
        points: p.points, maxPoints: p.maxPoints,
        districts: p.districts, updated: p.updated});
    }
    entries.sort((a, b) => b.points - a.points ||
      b.maxPoints - a.maxPoints);
    const body = {ok: true, serverChecked: true,
      entriesCount: entries.length,
      entries: entries.slice(0, 100)};
    rankingCache = {at: now, body};
    return json(body);
  }
  if (url.pathname === '/snapshot' && request.method === 'POST') {
    const len = Number(request.headers.get('content-length') || 0);
    if (len > 8192)
      return json({ok: false, error: 'zu groß'}, 413);
    let r;
    try { r = await request.json(); } catch (e) {
      return json({ok: false, error: 'kein JSON'}, 400);
    }
    const now = Date.now();
    const problem = validateSnapshot(r, now);
    if (problem) return json({ok: false, error: problem}, 400);
    // Client sendet höchstens alle 10 Minuten; 12/Minute lässt
    // Retries zu und stoppt Spam. IP-Grenze best-effort.
    if (!rateOk('snap:' + r.player, 12, now))
      return json({ok: false, error: 'zu viele Snapshots'}, 429);
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (ip && !rateOk('ip:' + ip, 60, now))
      return json({ok: false, error: 'zu viele Anfragen'}, 429);
    const key = 'player:' + r.player;
    const raw = await kv.get(key);
    const prev = raw ? JSON.parse(raw) : null;
    // Replay: gleiche Nonce oder älterer Stand als zuletzt
    // akzeptiert zählt nie doppelt / dreht nichts zurück.
    if (prev && (r.nonce === prev.lastNonce ||
        r.ts < (prev.snapshotTs || 0)))
      return json({ok: false,
        error: 'Snapshot schon gezählt'}, 409);
    if (!growthAllowed(prev, r, now))
      // 429, nicht 400: Queue behält den Snapshot und versucht
      // es später; mit verstrichener Zeit wird er plausibel.
      return json({ok: false,
        error: 'Wachstum unplausibel, später erneut'}, 429);
    const name = String(r.name || (prev && prev.name) || 'Spieler')
      .replace(/[<>&"'\u0000-\u001f]/g, '').slice(0, 24) ||
      'Spieler';
    // Unverändert: kein KV-Schreibzugriff (Free-Rahmen schonen).
    if (prev && prev.points === r.points &&
        prev.districts === r.districts &&
        prev.money === Math.floor(r.money) && prev.name === name)
      return json({ok: true, counted: false, unchanged: true,
        points: prev.points, maxPoints: prev.maxPoints});
    const p = {
      name,
      points: r.points,
      maxPoints: Math.max(prev ? prev.maxPoints || 0 : 0, r.points),
      districts: r.districts, money: Math.floor(r.money),
      updated: now, snapshotTs: r.ts, lastNonce: r.nonce};
    await kv.put(key, JSON.stringify(p));
    rankingCache = {at: 0, body: null};
    return json({ok: true, counted: true, points: p.points,
      maxPoints: p.maxPoints});
  }
  return json({ok: false, error: 'nicht gefunden'}, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
