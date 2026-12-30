// Runenlande Server-Schutz 3.45 (Cloudflare Worker + KV RANKING).
// Parallel zum Handy/MQTT-Weg: Server rechnet Highscore-Werte nach,
// dedupliziert Spiele, erkennt Widersprueche/Replays und protokolliert
// Auffaelligkeiten, statt still zu ueberschreiben. Kein Key/Secret im
// Client; Pruefsumme ist nur eine Huerde, Plausibilitaet entscheidet.
// KV-sparsam: Schreiben nur bei neuem/geaendertem Eintrag, neuer
// Bestaetigung durch einen weiteren Teilnehmer oder neuer Anomalie.
const SALT = ['rl', 'srv', '2026'].join('-');
const ZONES = ['startdorf','dunkelwald','spinnenhoehle','wueste',
  'schneeberge','aschenlande','nebelmoor','kristallhoehlen',
  'sturmkueste','runenfeste'];
const MODES = ['single','arena1','arena2','coop'];
export function stable(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  return '{' + Object.keys(v).sort().map(k =>
    JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
}
export function checksum(str) {
  let h1 = 5381, h2 = 52711; const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}
export function signPayload(r) {
  return checksum(stable({mode:r.mode, reporter:r.reporter,
    entry:r.entry, nonce:r.nonce, ts:r.ts}));
}
const ID = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const intIn = (v,a,b) => Number.isInteger(v) && v >= a && v <= b;
function cleanStrings(v, depth) {
  if (depth > 6) return null;
  if (typeof v === 'string') return v.replace(/[<>\u0000-\u001f]/g,'').slice(0,200);
  if (Array.isArray(v)) return v.slice(0,20).map(x => cleanStrings(x, depth+1));
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).slice(0,60)) o[k] = cleanStrings(v[k], depth+1);
    return o;
  }
  return (typeof v === 'number' && isFinite(v)) || typeof v === 'boolean' ? v : null;
}
export function singlePoints(e) {
  return e.level*1000 + Math.max(0,ZONES.indexOf(e.highestZone))*300 +
    e.bosses*500 + e.questsDone*200 + Math.min(5000, e.kills*5);
}
export function coopPoints(e) {
  const modePts = e.mode==='boss'?300:(e.mode==='waves'||e.mode==='event')?250:200;
  let raw = (ZONES.indexOf(e.zone)+1)*200 + modePts + e.team.length*50 +
    (e.won?500:0) - Math.min(200, e.rounds*5);
  raw = Math.max(10, raw);
  return e.won ? raw : Math.max(5, Math.round(raw/4));
}
function participants(mode, e) {
  if (mode==='single') return [e.playerId];
  if (mode==='arena1') return [e.winner&&e.winner.id, e.loser&&e.loser.id];
  if (mode==='arena2') return [...(e.team1||[]),...(e.team2||[])].map(p=>p&&p.id);
  return (e.team||[]).map(p=>p&&p.id);
}
export function canonical(mode, e) {
  const ids = a => (a||[]).map(p=>p.id).sort().join('+');
  if (mode==='arena1') return ['a1',e.winner.id,e.loser.id,e.winnerDelta,e.loserDelta,e.rounds].join('|');
  if (mode==='arena2') return ['a2',ids(e.team1),ids(e.team2),e.winnerTeam,e.rounds].join('|');
  if (mode==='coop') return ['coop',ids(e.team),e.zone,e.mode,e.won?1:0,e.rounds,e.score].join('|');
  return 'single|' + e.playerId + '|' + e.points + '|' + e.level;
}
export function validate(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Objekt';
  if (!MODES.includes(r.mode)) return 'Modus ungueltig';
  if (!ID.test(String(r.reporter||''))) return 'Reporter ungueltig';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce||''))) return 'Nonce ungueltig';
  if (!r.ts || r.ts > nowMs + 10*60000 || nowMs - r.ts > 30*86400000)
    return 'Zeit unplausibel';
  if (r.sig !== signPayload(r)) return 'Pruefsumme falsch';
  const e = r.entry;
  if (!e || typeof e !== 'object') return 'Eintrag fehlt';
  const parts = participants(r.mode, e);
  if (parts.some(id => !ID.test(String(id||'')))) return 'Teilnehmer ungueltig';
  if (new Set(parts).size !== parts.length) return 'Teilnehmer doppelt';
  if (!parts.includes(r.reporter)) return 'Reporter kein Teilnehmer';
  if (r.mode==='single') {
    if (e.playerId !== r.reporter) return 'Fremder Einzelspieler-Stand';
    if (!intIn(e.level,1,60) || !ZONES.includes(e.highestZone) ||
        !intIn(e.bosses,0,10) || !intIn(e.questsDone,0,60) ||
        !intIn(e.kills,0,100000) || !intIn(e.deaths,0,100000) ||
        !intIn(e.gold,0,1000000) || !intIn(e.xp,0,100000))
      return 'Werte unplausibel';
    if (e.points !== singlePoints(e)) return 'Punkte manipuliert';
    // Gebiet/Bosse/Quests muessen zum Level passen (grosszuegig).
    if (ZONES.indexOf(e.highestZone) > Math.min(9, Math.floor((e.level+11)/6)))
      return 'Gebiet passt nicht zum Level';
  } else {
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(String(e.matchId||''))) return 'Spiel-ID ungueltig';
    if (!intIn(e.rounds,1,200)) return 'Runden unplausibel';
    if (!['online','wifi','bt'].includes(e.transport||'online')) return 'Transport ungueltig';
    if (r.mode==='arena1') {
      if (parts.length!==2 || !intIn(e.winnerDelta,0,24) || !intIn(e.loserDelta,-24,0))
        return 'Arena-Werte unplausibel';
    }
    if (r.mode==='arena2') {
      if (parts.length!==4 || ![1,2].includes(e.winnerTeam) || e.transport==='bt')
        return 'Team-Werte unplausibel';
    }
    if (r.mode==='coop') {
      if (parts.length<2 || parts.length>4 || !ZONES.includes(e.zone) ||
          !['boss','elite','waves','event'].includes(e.mode) ||
          e.score !== coopPoints(e)) return 'Koop-Werte manipuliert';
    }
  }
  return '';
}
function json(o, status=200) {
  return new Response(JSON.stringify(o), {status, headers:{
    'content-type':'application/json','access-control-allow-origin':'*',
    'access-control-allow-headers':'content-type',
    'access-control-allow-methods':'GET,POST,OPTIONS'}});
}
const buckets = new Map();
function rateOk(key, limit, now) {
  const k = key + ':' + Math.floor(now/60000);
  const n = (buckets.get(k)||0)+1; buckets.set(k,n);
  if (buckets.size>10000) buckets.clear();
  return n<=limit;
}
let cache = {at:0, body:null};
async function noteAnomaly(kv, kind, mode, id, detail, reporter) {
  const key = 'anomaly:' + checksum([kind,mode,id,detail,reporter].join('|'));
  if (await kv.get(key)) return false;
  await kv.put(key, JSON.stringify({kind,mode,id,detail,reporter,at:Date.now()}),
    {expirationTtl: 90*86400});
  return true;
}
export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method==='OPTIONS') return json({ok:true});
  const kv = env && env.RANKING;
  if (!kv) return json({ok:false,error:'KV-Binding RANKING fehlt'},500);
  if (url.pathname==='/health' && request.method==='GET')
    return json({ok:true,service:'runenlande-schutz',version:'3.45',kv:true});
  if (url.pathname==='/ranking' && request.method==='GET') {
    const now = Date.now();
    if (cache.body && now-cache.at<60000) return json(cache.body);
    const entries = {single:[],arena1:[],arena2:[],coop:[]};
    const list = await kv.list({prefix:'hs:'});
    for (const k of list.keys.slice(0,1000)) {
      const raw = await kv.get(k.name); if (!raw) continue;
      try { const rec=JSON.parse(raw);
        if (entries[rec.mode]) entries[rec.mode].push(
          {...rec.entry, serverChecked:true, confirmations:rec.confirmations||[]});
      } catch(e) {}
    }
    for (const m of MODES) entries[m] = entries[m]
      .sort((a,b)=>((b.points||b.score||b.ts||0)-(a.points||a.score||a.ts||0))).slice(0,200);
    const body={ok:true,serverChecked:true,entries};
    cache={at:now,body}; return json(body);
  }
  if ((url.pathname==='/highscore'||url.pathname==='/match') && request.method==='POST') {
    if (Number(request.headers.get('content-length')||0)>16384)
      return json({ok:false,error:'zu gross'},413);
    let r; try { r=await request.json(); } catch(e) {
      return json({ok:false,error:'kein JSON'},400); }
    const now=Date.now(), problem=validate(r,now);
    if (problem) return json({ok:false,error:problem},400);
    if (!rateOk('p:'+r.reporter,30,now)) return json({ok:false,error:'zu viele Meldungen'},429);
    const ip=request.headers.get('cf-connecting-ip')||'';
    if (ip && !rateOk('ip:'+ip,120,now)) return json({ok:false,error:'zu viele Anfragen'},429);
    const e=cleanStrings(r.entry,0);
    const id=r.mode==='single'?e.playerId:e.matchId;
    const key='hs:'+r.mode+':'+id;
    const raw=await kv.get(key);
    const prev=raw?JSON.parse(raw):null;
    if (prev && prev.lastNonce===r.nonce)
      return json({ok:false,error:'Replay schon gezaehlt'},409);
    if (r.mode!=='single' && prev) {
      if (prev.canonical!==canonical(r.mode,e)) {
        await noteAnomaly(kv,'conflict',r.mode,id,
          'anderes Ergebnis als zuerst gemeldet',r.reporter);
        return json({ok:false,conflict:true,
          error:'Widerspruch: erstes Ergebnis bleibt, Auffaelligkeit protokolliert'},409);
      }
      if ((prev.confirmations||[]).includes(r.reporter))
        return json({ok:false,error:'Spiel schon gezaehlt'},409);
      prev.confirmations=[...(prev.confirmations||[]),r.reporter];
      prev.lastNonce=r.nonce; prev.updated=now;
      await kv.put(key,JSON.stringify(prev)); cache={at:0,body:null};
      return json({ok:true,counted:false,confirmed:true,
        confirmations:prev.confirmations});
    }
    if (r.mode==='single' && prev) {
      if ((e.updatedAt||0) < (prev.entry.updatedAt||0))
        return json({ok:false,error:'Aelterer Stand schon ueberholt'},409);
      const days=Math.max(0,(now-(prev.updated||now))/86400000);
      const growth=e.points-(prev.entry.points||0);
      if (growth>5000+20000*days || e.level-(prev.entry.level||1)>5+10*days) {
        await noteAnomaly(kv,'growth',r.mode,id,
          'Wachstum unplausibel: +'+growth+' Punkte',r.reporter);
        return json({ok:false,error:'Wachstum unplausibel, spaeter erneut'},429);
      }
      if (stable(prev.entry)===stable(e))
        return json({ok:true,counted:false,unchanged:true});
    }
    const rec={mode:r.mode,entry:e,canonical:canonical(r.mode,e),
      confirmations:[r.reporter],lastNonce:r.nonce,updated:now};
    await kv.put(key,JSON.stringify(rec)); cache={at:0,body:null};
    return json({ok:true,counted:true,serverChecked:true});
  }
  return json({ok:false,error:'nicht gefunden'},404);
}
export default { fetch(request,env){return handle(request,env);} };
