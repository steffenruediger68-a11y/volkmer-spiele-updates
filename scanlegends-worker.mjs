// ScanLegends Server-Schutz (Pilot, Cloudflare Worker, kostenlos).
// Prueft Kampfergebnisse auf Plausibilitaet und rechnet die
// globale Rangliste serverseitig. Ehrlich: Der Client bleibt
// manipulierbar, die Pruefsumme ist kein Geheimnis (sie steht
// in der App) – sie stoppt nur bequemes Faelschen lokaler
// Werte. Manipulierte lokale Siege/Niederlagen werden nicht
// uebernommen: Gezaehlt wird nur, was hier als einzelnes,
// plausibles Ergebnis ankommt.
const MODES = ['Arena 1 gegen 1', 'Arena 1vs1', 'Arena Einsatz',
  'Deck-Kampf 4 Karten', 'Raid', 'Kartenkrieg'];
const RESULTS = ['Gewonnen', 'Verloren', 'Aufgegeben',
  'Unentschieden'];
// Verschleierter App-Schluessel (kein echtes Geheimnis).
const SALT = ['sl', 'srv', '2026', 'pil', 'ot'].join('-');
export function checksum(str) {
  let h1 = 5381, h2 = 52711;
  const s = SALT + '|' + str;
  for (let i = 0; i < s.length; i++) {
    h1 = ((h1 << 5) + h1 + s.charCodeAt(i)) >>> 0;
    h2 = ((h2 << 5) + h2 ^ s.charCodeAt(i)) >>> 0;
  }
  return h1.toString(36) + '.' + h2.toString(36);
}

// 1.29: Karte aus Barcode serverseitig nachrechnen.
// Exakt dieselbe deterministische Formel wie logic.js
// cardFromCode (Hash/PRNG + Reihenfolge der Zufallszahlen).
// Ehrliche Karten bleiben unveraendert; manipulierte
// Seltenheit/Werte/Klasse/Level-Boni zaehlen nicht fuer
// die Rangliste. Kein Lockout: Spiel laeuft offline weiter,
// geprueft wird beim Upload (auch aus der Offline-Queue).
const CARD_CHECK_FROM = Date.UTC(2026, 11, 26);
const SPECIES_ELEMENT = ['Feuer','Schatten','Natur','Wasser','Eis',
  'Feuer','Erde','Sturm','Licht','Schatten','Natur','Erde','Wasser',
  'Erde','Licht','Schatten','Arkan','Eis','Feuer','Licht','Schatten',
  'Sturm','Natur','Sturm','Arkan','Sturm','Natur','Natur','Feuer',
  'Licht','Arkan','Wasser',
  // 1.78 neue Arten 32-63
  'Feuer','Wasser','Natur','Schatten','Licht','Eis','Erde','Sturm',
  'Arkan','Feuer','Wasser','Natur','Schatten','Licht','Eis','Erde',
  'Sturm','Arkan','Feuer','Wasser','Natur','Schatten','Licht','Eis',
  'Erde','Sturm','Arkan','Feuer','Wasser','Natur','Schatten','Licht'];
const SPECIES_CLASS = ['Krieger','Zauberer','Druide','Magier',
  'Magier','Mönch','Krieger','Jäger','Paladin','Nekromant','Jäger',
  'Krieger','Krieger','Nekromant','Mönch','Schurke','Magier','Magier',
  'Krieger','Paladin','Schurke','Zauberer','Zauberer','Jäger',
  'Zauberer','Jäger','Druide','Schurke','Krieger','Paladin','Magier',
  'Krieger',
  // 1.78 neue Arten 32-63
  'Jäger','Mönch','Krieger','Schurke','Paladin','Krieger','Paladin',
  'Jäger','Zauberer','Magier','Magier','Druide','Schurke','Paladin',
  'Magier','Krieger','Magier','Nekromant','Krieger','Jäger','Druide',
  'Nekromant','Mönch','Jäger','Schurke','Zauberer','Krieger','Schurke',
  'Paladin','Magier','Magier','Zauberer'];
const CLASS_STATS = {
  'Krieger':[1.1,1.25,['spott','schild','wut']],
  'Paladin':[0.95,1.2,['spott','heilung','schild']],
  'Mönch':[0.5,1.05,['heilung','segen','regen']],
  'Druide':[0.7,1.2,['heilung','regen','staerke']],
  'Magier':[1.1,0.8,['flamme','frost','ziehen']],
  'Zauberer':[1.1,0.9,['frost','ziehen','staerke']],
  'Jäger':[1.2,1.0,['sturm','gift','ziehen']],
  'Schurke':[1.25,0.75,['gift','sturm','wut']],
  'Nekromant':[1.05,0.95,['flamme','wut','segen']]};
const RARITY_IDS = ['gewoehnlich','selten','episch','legendaer'];
const VARIANT_IDS = ['normal','rubin','saphir','smaragd',
  'amethyst','gold'];
// 2.32 Erstfund-Chronik: Kartenname exakt wie logic.js
// (Name-Kern je Art + Praefix/Suffix aus derselben
// Zufallsfolge, direkt nach Angriff/Leben).
const SPECIES_CORE = ['Pyrox','Voidar','Terrak','Aqualis',
  'Glacior','Solara','Brumak','Voltek','Aurion','Morvain',
  'Sylvana','Thorgar','Kraath','Amunor','Lumira','Nyx',
  'Orin','Frostia','Ignarak','Seraphim','Vespera',
  'Kupferzahn','Morgana','Aurelius','Kitsura','Donar',
  'Uralta','Vexana','Akuma','Freya','Astragon','Tiefmar',
  'Fenrion','Mariselle','Brommgar','Noctivar','Solenne',
  'Kryost','Granivar','Zephyra','Arcanis','Vulkar',
  'Nerissa','Florina','Umbrex','Clarion','Ymirra',
  'Terramok','Voltara','Mystivar','Ignivar','Aquilon',
  'Sylvaris','Morvessa','Serenna','Glacira','Petraxa',
  'Tempestar','Runalith','Emberlyn','Thalor','Verdania',
  'Obscurion','Aurorax'];
const VARIANT_NAMES = {normal:'',rubin:'Rubin-',
  saphir:'Saphir-',smaragd:'Smaragd-',
  amethyst:'Amethyst-',gold:'Gold-'};
const NAME_PRE = ['','','','','','','','','Großer ',
  'Wilder ','Stiller ','Uralter ','Junger ','Dunkler ',
  'Heller ','Schneller ','Starker ','Weiser ','Grimmiger ',
  'Sanfter ','Stolzer ','Wachsamer ','Flinker ','Mächtiger ',
  'Einsamer ','Furchtloser ','Verborgener ','Leuchtender ',
  'Donnernder ','Flüsternder ','Ewiger '];
const NAME_SUF = ['','','','','','','','',' der Tiefe',
  ' der Höhe',' des Waldes',' des Sturms',' der Nacht',
  ' des Lichts',' der Asche',' der Sterne'];
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193);
    h ^= (str.charCodeAt(i) >> 8) & 0xff;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
function rng(seedStr) {
  let a = hash32(seedStr);
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function expandUpcE(code) {
  if (!/^\d{8}$/.test(code)) return code;
  const ns = code[0], d = code.slice(1, 7), check = code[7];
  const last = d[5]; let body;
  if (last === '0' || last === '1' || last === '2')
    body = ns + d[0] + d[1] + last + '0000' + d[2] + d[3] + d[4];
  else if (last === '3')
    body = ns + d[0] + d[1] + d[2] + '00000' + d[3] + d[4];
  else if (last === '4')
    body = ns + d[0] + d[1] + d[2] + d[3] + '00000' + d[4];
  else body = ns + d.slice(0, 5) + '0000' + last;
  return body + check;
}
export function cardSeed(codeKey) {
  const m = /#g3-([a-z0-9]{6,12})$/.exec(String(codeKey || ''));
  return m ? m[1] : '';
}
export function canonicalCardKey(codeKey) {
  const seed = cardSeed(codeKey);
  const gen = seed ? '#g3-' + seed
    : /#g2$/.test(String(codeKey || '')) ? '#g2' : '';
  const s = String(codeKey || '').replace(/#g[23](-[a-z0-9]{6,12})?$/, '');
  const i = s.indexOf(':');
  let fmt = i >= 0 ? s.slice(0, i) : 'CODE';
  let c = (i >= 0 ? s.slice(i + 1) : s).replace(/[\s-]/g, '');
  if (fmt === 'UPC-E') { fmt = 'UPC-A'; c = expandUpcE(c); }
  if (fmt === 'UPC-A' && c.length === 12) { fmt = 'EAN-13'; c = '0' + c; }
  return fmt + ':' + c + gen;
}
function checksumOk(code) {
  if (!/^\d+$/.test(code)) return false;
  const n = code.length;
  if (n !== 8 && n !== 12 && n !== 13) return false;
  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    const fromRight = n - 2 - i;
    sum += Number(code[i]) * (fromRight % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10 === Number(code[n - 1]);
}
function validCardKey(key) {
  const s = String(key || '').replace(/#g[23](-[a-z0-9]{6,12})?$/, '');
  if (/^RAID:[A-Za-z0-9._-]{1,80}$/.test(s)) return true;
  const m = /^(EAN-13|EAN-8|UPC-A|UPC-E):(\d+)$/.exec(s);
  if (!m) return false;
  const len = {'EAN-13':13,'EAN-8':8,'UPC-A':12,'UPC-E':8}[m[1]];
  if (m[2].length !== len) return false;
  return m[1] === 'UPC-E'
    ? checksumOk(expandUpcE(m[2])) : checksumOk(m[2]);
}
export function cardFromBarcode(codeKey) {
  const key = String(codeKey);
  const seed = cardSeed(key);
  const r = rng(seed ? 'codemon-v3|' + canonicalCardKey(key).replace(/#g3-[a-z0-9]+$/, '') + '|' + seed : 'codemon-v1|' + canonicalCardKey(key));
  const ri = n => Math.floor(r() * n);
  const roll = Math.floor(r() * 1000);
  const tier = roll < 550 ? 0 : roll < 830 ? 1 : roll < 950 ? 2 : 3;
  const species = ri(/#g[23]/.test(key) ? 64 : 32);
  const variant = VARIANT_IDS[ri(6)];
  const className = SPECIES_CLASS[species];
  const cls = CLASS_STATS[className];
  const ability = cls[2][ri(cls[2].length)];
  let abilityValue = 2;
  if (ability === 'ziehen') abilityValue = tier >= 2 ? 2 : 1;
  if (ability === 'flamme') abilityValue = 2 + (tier >= 3 ? 1 : 0);
  if (ability === 'heilung') abilityValue = 2 + (tier >= 3 ? 1 : 0);
  if (ability === 'segen') abilityValue = 3 + Math.min(tier, 1);
  const manaRanges = [[1,4],[2,5],[3,6],[4,7]];
  const mr = manaRanges[tier];
  const mana = mr[0] + ri(mr[1] - mr[0] + 1);
  // 3.49 Balance wie App: gleiches Budget, kein Meta-Barcode
  const budget = 12 + ri(3);
  const atkShare = 0.40 + r() * 0.15;
  const rawAtk = budget * atkShare * cls[0];
  const rawHp = (budget - budget * atkShare) * cls[1];
  const norm = budget / (rawAtk + rawHp);
  const attack = Math.max(1, Math.round(rawAtk * norm));
  const health = Math.max(1, Math.round(rawHp * norm));
  const namePre = NAME_PRE[ri(NAME_PRE.length)];
  const nameSuf = NAME_SUF[ri(NAME_SUF.length)];
  return {key, rarity: RARITY_IDS[tier], tier, species,
    element: SPECIES_ELEMENT[species], variant, className,
    mana, attack, health, ability, abilityValue,
    name: (namePre + VARIANT_NAMES[variant] +
      SPECIES_CORE[species] + nameSuf).trim()};
}
function levelFromXp(xp) {
  let level = 1, rest = Math.max(0, Math.floor(Number(xp) || 0));
  while (level < 20 && rest >= level * 50) {
    rest -= level * 50; level++;
  }
  return level;
}
function intIn(v, lo, hi) {
  return Number.isInteger(v) && v >= lo && v <= hi;
}
export function validateCards(r) {
  // Alte Queue-Ergebnisse vor 1.29 hatten keine Kartenangabe
  // und duerfen nicht verloren gehen. Neue Ergebnisse muessen
  // ihre Kampfkarten mitschicken.
  if (!Array.isArray(r.cards))
    return r.ts < CARD_CHECK_FROM ? '' : 'Karten fehlen';
  // 2.30: Raid nutzt 1 gewaehlte Karte, alte Clients
  // schickten das Deck (1-4 Karten, Deck darf < 4 sein).
  // Arena exakt 1, Deck-Kampf exakt 4, Kartenkrieg 1-32.
  if (r.mode === 'Kartenkrieg' || r.mode === 'Raid') {
    const max = r.mode === 'Raid' ? 4 : 32;
    if (r.cards.length < 1 || r.cards.length > max)
      return 'Kartenanzahl falsch';
  } else {
    const want = r.mode.indexOf('Arena') === 0 ? 1 : 4;
    if (r.cards.length !== want) return 'Kartenanzahl falsch';
  }
  const seen = new Set();
  for (const c of r.cards) {
    if (!c || typeof c !== 'object' || !validCardKey(c.key))
      return 'Karte ungültig';
    const canon = canonicalCardKey(c.key).replace(/#g[23](-[a-z0-9]{6,12})?$/, '');
    if (seen.has(canon)) return 'Karte doppelt';
    seen.add(canon);
    const real = cardFromBarcode(c.key);
    for (const f of ['rarity','tier','species','element','variant',
        'className','mana','attack','health','ability',
        'abilityValue'])
      if (c[f] !== real[f]) return 'Karte manipuliert: ' + f;
    const p = c.progress;
    const skillLevels = p && p.skill &&
      Array.isArray(p.skill.attacks) && Array.isArray(p.skill.magics)
      ? p.skill.attacks.concat(p.skill.magics) : null;
    if (!p || !intIn(p.xp, 0, 1000000) || !p.skill || !p.stats ||
        !skillLevels || skillLevels.length !== 8 ||
        skillLevels.some(v => !intIn(v, 0, 10)) ||
        !intIn(p.stats.atk, 0, 10) || !intIn(p.stats.hp, 0, 10) ||
        !intIn(p.stats.heal, 0, 10) ||
        !intIn(p.stats.shield, 0, 10) ||
        !intIn(p.stats.mana, 0, 2))
      return 'Kartenfortschritt manipuliert';
    const level = levelFromXp(p.xp);
    if (skillLevels.reduce((a, b) => a + b, 0) > level - 1 ||
        p.stats.atk + p.stats.hp + p.stats.heal + p.stats.shield +
          p.stats.mana * 2 > (level - 1) * 2)
      return 'Kartenpunkte manipuliert';
    if (c.level !== level ||
        c.effAttack !== real.attack + p.stats.atk ||
        c.effHealth !== real.health + p.stats.hp ||
        c.effMana !== Math.max(1, real.mana - p.stats.mana))
      return 'Kartenwerte manipuliert';
  }
  return '';
}
export function cardsSigPart(cards) {
  if (!Array.isArray(cards)) return '';
  return cards.map(c => [c.key,c.rarity,c.tier,c.species,c.element,
    c.variant,c.className,c.mana,c.attack,c.health,c.ability,
    c.abilityValue,c.level,c.effMana,c.effAttack,c.effHealth,
    c.progress && c.progress.xp,
    c.progress && c.progress.skill &&
      Array.isArray(c.progress.skill.attacks)
      ? c.progress.skill.attacks.join('/') : '',
    c.progress && c.progress.skill &&
      Array.isArray(c.progress.skill.magics)
      ? c.progress.skill.magics.join('/') : '',
    c.progress && c.progress.stats && c.progress.stats.atk,
    c.progress && c.progress.stats && c.progress.stats.hp,
    c.progress && c.progress.stats && c.progress.stats.heal,
    c.progress && c.progress.stats && c.progress.stats.shield,
    c.progress && c.progress.stats && c.progress.stats.mana
  ].join(',')).join(';');
}

export function signResult(r) {
  const base = [r.player, r.mode, r.result, r.round,
    r.ts, r.nonce];
  if (Array.isArray(r.cards)) base.push(cardsSigPart(r.cards));
  return checksum(base.join('|'));
}
export function validateResult(r, nowMs) {
  if (!r || typeof r !== 'object') return 'kein Ergebnis';
  if (!/^[A-Za-z0-9-]{4,40}$/.test(String(r.player || '')))
    return 'Spieler ungültig';
  if (MODES.indexOf(r.mode) < 0) return 'Modus ungültig';
  if (RESULTS.indexOf(r.result) < 0) return 'Ergebnis ungültig';
  if (!Number.isInteger(r.round) || r.round < 1 ||
      r.round > (r.mode === 'Kartenkrieg' ? 63 : 60))
    return 'Runde unplausibel';
  if (!Number.isInteger(r.xp) || r.xp < 0 || r.xp > 200)
    return 'XP unplausibel';
  // Ergebniszeit (ts) ist die Kampfzeit, nicht die
  // Uploadzeit: Offline-Ergebnisse kommen spaeter an und
  // duerfen nicht an der Zeitpruefung scheitern. Erlaubt:
  // bis 30 Tage alt, hoechstens 10 Minuten in der Zukunft
  // (Uhren-Toleranz). Replay-Schutz bleibt die Nonce.
  if (!Number.isInteger(r.ts) || r.ts > nowMs + 10 * 60 * 1000 ||
      nowMs - r.ts > 30 * 24 * 3600 * 1000)
    return 'Zeit unplausibel';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(String(r.nonce || '')))
    return 'Nonce ungültig';
  if (r.sig !== signResult(r)) return 'Prüfsumme falsch';
  // 2.97 Multiplayer parallel Server+Handy: optionale
  // Spiel-Kennung (Pruefsumme, keine IDs im Klartext).
  if (r.match != null) {
    if (!/^[a-z0-9]+\.[a-z0-9]+$/.test(String(r.match)) ||
        r.matchSig !== checksum([r.player, r.match, r.mode,
          r.result].join('|')))
      return 'Spiel-Kennung ungültig';
  }
  const cardProblem = validateCards(r);
  if (cardProblem) return cardProblem;
  return '';
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS'}});
}
// 2.30 KV sparsam: Ergebnis-Rate-Limit nur im Isolate
// (kein KV-Schreibzugriff je Ergebnis; ehrliche Grenze:
// mehrere Isolates zaehlen getrennt, Nonce+Spieler bleiben
// die 2 KV-Schreibzugriffe je gezaehltem Ergebnis).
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
// 2.99 Sichere Kopplung (Pairing) zweier Handys: Das eine
// Handy legt einen verschluesselten Blob unter dem
// SHA-256-Hash des Kopplungscodes ab, das andere holt ihn
// genau einmal ab. Der Server sieht nie Code oder Klartext
// (nur Hash + Ciphertext-Blob) und loggt beides nie -
// hier gibt es bewusst kein console.log. Ehrliche Grenze:
// KV ist eventually consistent, Lesen+Loeschen ist nicht
// atomar; zwei gleichzeitige Redeems aus verschiedenen
// Regionen koennten theoretisch beide den Blob sehen.
// Sequentiell gilt: zweites Redeem = 404. Fuer eine harte
// Garantie braeuchte es ein Durable Object.
const PAIR_BLOB_MAX = 600000;
const PAIR_TTL_MAX = 900;
function pairIp(request) {
  // Nur cf-connecting-ip: von Cloudflare gesetzt und nicht
  // faelschbar. x-forwarded-for waere spoofbar und wird
  // ignoriert; ohne Header teilen sich alle einen Eimer.
  return request.headers.get('cf-connecting-ip') || 'unknown';
}
function pairKeyHash(v) {
  const s = String(v || '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : '';
}
function pairBlobOk(v) {
  return typeof v === 'string' && v.length >= 4 &&
    v.length <= PAIR_BLOB_MAX && v.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(v);
}
let rankingCache = null;
let chronikCache = null;
async function readJson(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}
export function publicErstfund(e, player) {
  return {name: e.name, ts: e.ts, card: e.card,
    mine: !!player && e.player === player};
}
export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return json({ok: true});
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ok: true, service: 'scanlegends-schutz',
      version: '2.99', chronik: true, matchCheck: true,
      pair: true});
  const kv = env.RANKING;
  if (!kv) return json({ok: false, error: 'KV fehlt'}, 500);
  if (url.pathname === '/ranking' && request.method === 'GET') {
    if (rankingCache && Date.now() - rankingCache.at < 20000)
      return json(rankingCache.body);
    const list = await kv.list({prefix: 'player:'});
    const entries = [];
    for (const k of list.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const p = JSON.parse(raw);
      entries.push({name: p.name, wins: p.wins, losses: p.losses,
        quotient: p.wins / Math.max(1, p.losses)});
    }
    entries.sort((a, b) => b.quotient - a.quotient ||
      b.wins - a.wins);
    const body = {ok: true, serverChecked: true,
      cardChecked: true, entriesCount: entries.length,
      entries: entries.slice(0, 100)};
    rankingCache = {at: Date.now(), body};
    return json(body);
  }
  if (url.pathname === '/card-roll' && request.method === 'POST') {
    const r = await readJson(request, 2048);
    if (!r) return json({ok: false, error: 'kein JSON'}, 400);
    // Nur echte Produkt-Barcodes, keine Raid-Belohnungs-
    // schluessel und kein schon vergebener Seed im Eingang.
    if (!/^[A-Za-z0-9-]{4,40}$/.test(String(r.player || '')) ||
        !validCardKey(r.codeKey) || cardSeed(r.codeKey) ||
        /^RAID:/.test(String(r.codeKey || '')))
      return json({ok: false, error: 'Karte ungültig'}, 400);
    const canon = canonicalCardKey(r.codeKey)
      .replace(/#g[23](-[a-z0-9]{6,12})?$/, '');
    const rollKey = 'cardroll:' + r.player + ':' + canon;
    let seed = await kv.get(rollKey);
    if (!seed) {
      const day = Math.floor(Date.now() / 86400000);
      const rateKey = 'cardrate:' + r.player + ':' + day;
      const rate = parseInt(await kv.get(rateKey) || '0', 10);
      if (rate >= 80)
        return json({ok: false, error: 'zu viele neue Karten heute'}, 429);
      const buf = new Uint32Array(2);
      crypto.getRandomValues(buf);
      seed = (buf[0].toString(36) + buf[1].toString(36))
        .replace(/[^a-z0-9]/g, '').slice(0, 10).padStart(6, '0');
      await kv.put(rollKey, seed);
      await kv.put('cardseed:' + canon + ':' + seed, r.player);
      await kv.put(rateKey, String(rate + 1), {expirationTtl: 172800});
    }
    return json({ok: true, key: canon + '#g3-' + seed, seed});
  }
  // 2.32 Erstfund-Chronik: Wer einen Barcode als Erster
  // aufnimmt, steht mit Name/Datum/Karte in der Chronik.
  // Barcode und Spieler-ID werden nie zurueckgegeben.
  // KV sparsam: 1 Lesen je Anspruch, Schreiben nur beim
  // echten Erstfund (Eintrag + Liste, Liste max. 100).
  if (url.pathname === '/chronik' && request.method === 'GET') {
    const player = url.searchParams.get('player') || '';
    let entries;
    if (chronikCache && Date.now() - chronikCache.at < 20000) {
      entries = chronikCache.entries;
    } else {
      const raw = await kv.get('chronik:latest');
      entries = raw ? JSON.parse(raw) : [];
      chronikCache = {at: Date.now(), entries};
    }
    return json({ok: true, entries: entries.map(e =>
      publicErstfund(e, player))});
  }
  if (url.pathname === '/erstfund' && request.method === 'POST') {
    const r = await readJson(request, 2048);
    if (!r) return json({ok: false, error: 'kein JSON'}, 400);
    if (!/^[A-Za-z0-9-]{4,40}$/.test(String(r.player || '')) ||
        !validCardKey(r.codeKey) ||
        /^RAID:/.test(String(r.codeKey || '')))
      return json({ok: false, error: 'Karte ungültig'}, 400);
    if (rateLimited(r.player, 120, 3600000))
      return json({ok: false, error: 'zu viele Einträge'}, 429);
    const canon = canonicalCardKey(r.codeKey)
      .replace(/#g[23](-[a-z0-9]{6,12})?$/, '');
    const seed = cardSeed(r.codeKey);
    if (seed) {
      // Nur wer die Karte selbst gescannt hat (Seed-
      // Besitzer), kann ihren Erstfund beanspruchen -
      // Tausch/Einsatz/Safe geben keinen Erstfund.
      const owner = await kv.get('cardseed:' + canon + ':' + seed);
      if (!owner)
        return json({ok: false,
          error: 'Karte nicht server-vergeben'}, 400);
      if (owner !== r.player)
        return json({ok: false,
          error: 'Erstfund nur für den Finder'}, 403);
    }
    const key = 'firstfind:' + canon;
    const raw = await kv.get(key);
    if (raw) {
      const e = JSON.parse(raw);
      return json({ok: true, first: false,
        mine: e.player === r.player,
        entry: publicErstfund(e, r.player)});
    }
    const card = cardFromBarcode(r.codeKey);
    const entry = {player: r.player, canon,
      name: String(r.name || 'Spieler')
        .replace(/[<>&"']/g, '').slice(0, 24) || 'Spieler',
      ts: Date.now(),
      card: {name: card.name, species: card.species,
        rarity: card.rarity, tier: card.tier,
        element: card.element, variant: card.variant,
        className: card.className}};
    await kv.put(key, JSON.stringify(entry));
    const rawList = await kv.get('chronik:latest');
    const list = rawList ? JSON.parse(rawList) : [];
    list.unshift(entry);
    await kv.put('chronik:latest',
      JSON.stringify(list.slice(0, 100)));
    chronikCache = null;
    return json({ok: true, first: true, mine: true,
      entry: publicErstfund(entry, r.player)});
  }
  if (url.pathname === '/result' && request.method === 'POST') {
    const r = await readJson(request, 262144);
    if (!r) return json({ok: false, error: 'kein JSON'}, 400);
    const problem = validateResult(r, Date.now());
    if (problem) return json({ok: false, error: problem}, 400);
    // 1.79: g3-Seeds muessen vom Server vergeben worden sein.
    // Selbstgebauter starker Seed zaehlt nicht fuer Rangliste.
    if (Array.isArray(r.cards)) {
      for (const c of r.cards) {
        const seed = cardSeed(c.key);
        if (!seed) continue;
        const canon = canonicalCardKey(c.key)
          .replace(/#g3-[a-z0-9]+$/, '');
        // Seed muss server-vergeben sein. Besitzer steht im
        // Wert; ein anderer Spieler wird nicht abgelehnt,
        // weil Karten ehrlich den Besitzer wechseln koennen
        // (Tausch, Arena-Einsatz, Kartenkrieg-Safe).
        if (!await kv.get('cardseed:' + canon + ':' + seed))
          return json({ok: false, error: 'Karte nicht server-vergeben'}, 400);
      }
    }
    // Replay-Schutz: jede Nonce nur einmal.
    const nonceKey = 'nonce:' + r.nonce;
    if (await kv.get(nonceKey))
      return json({ok: false, error: 'Ergebnis schon gezählt'}, 409);
    // Rate-Limit: max. 60 Ergebnisse pro Spieler und Stunde
    // (Offline-Warteschlange darf aufholen), nur im Isolate.
    if (rateLimited(r.player, 60, 3600000))
      return json({ok: false, error: 'zu viele Ergebnisse'}, 429);
    // 2.97 Multiplayer-Abgleich parallel zum Handy-Weg:
    // Beide Handys melden dasselbe Online-Spiel. Gleiches
    // Handy + gleiches Spiel = schon gezaehlt (409, keine
    // Doppelzaehlung). Gegner-Meldung muss passen (Sieg zu
    // Niederlage/Aufgabe, Unentschieden zu Unentschieden;
    // Raid = Team, alle melden dasselbe Ergebnis). Bei
    // Widerspruch wird protokolliert (anomaly:) und die
    // widersprechende Meldung NICHT gezaehlt - nichts wird
    // still ueberschrieben, das Handy-Ergebnis bleibt.
    // KV sparsam: nur Online-Spiele, 1 Lesen + 1 Schreiben.
    let matchCheck = null;
    if (r.match) {
      const matchKey = 'match:' + r.match;
      const rawMatch = await kv.get(matchKey);
      const rec = rawMatch ? JSON.parse(rawMatch)
        : {mode: r.mode, reports: [], ts: Date.now()};
      if (rec.reports.some(x => x.player === r.player))
        return json({ok: false,
          error: 'Spiel schon gezählt'}, 409);
      const others = rec.reports.filter(x =>
        x.player !== r.player);
      const maxPlayers = r.mode === 'Raid' ? 4 : 2;
      const fits = (a, b) => r.mode === 'Raid'
        ? (a === b || (a !== 'Gewonnen' && b !== 'Gewonnen' &&
            a !== 'Unentschieden' && b !== 'Unentschieden'))
        : (a === 'Gewonnen' && (b === 'Verloren' ||
            b === 'Aufgegeben')) ||
          (b === 'Gewonnen' && (a === 'Verloren' ||
            a === 'Aufgegeben')) ||
          (a === 'Unentschieden' && b === 'Unentschieden');
      if (rec.mode !== r.mode || others.length >= maxPlayers ||
          others.some(x => !fits(x.result, r.result))) {
        matchCheck = 'widerspruch';
        const anomalyKey = 'anomaly:' + r.match;
        if (!await kv.get(anomalyKey))
          await kv.put(anomalyKey, JSON.stringify({
            mode: r.mode, ts: Date.now(),
            reports: rec.reports.concat([{player: r.player,
              result: r.result, ts: r.ts}])}),
            {expirationTtl: 60 * 86400});
        return json({ok: true, counted: false, matchCheck,
          cardChecked: Array.isArray(r.cards)});
      }
      rec.reports.push({player: r.player, result: r.result,
        ts: r.ts});
      await kv.put(matchKey, JSON.stringify(rec),
        {expirationTtl: 60 * 86400});
      matchCheck = others.length ? 'abgeglichen'
        : 'erste-meldung';
    }
    await kv.put(nonceKey, '1', {expirationTtl: 60 * 86400});
    const key = 'player:' + r.player;
    const raw = await kv.get(key);
    const p = raw ? JSON.parse(raw)
      : {name: 'Spieler', wins: 0, losses: 0, draws: 0};
    p.name = String(r.name || p.name || 'Spieler')
      .replace(/[<>&"']/g, '').slice(0, 24) || 'Spieler';
    if (r.result === 'Gewonnen') p.wins++;
    else if (r.result === 'Unentschieden') p.draws++;
    else p.losses++;
    p.updated = Date.now();
    await kv.put(key, JSON.stringify(p));
    rankingCache = null;
    return json({ok: true, counted: true, matchCheck,
      cardChecked: Array.isArray(r.cards), wins: p.wins,
      losses: p.losses,
      quotient: p.wins / Math.max(1, p.losses)});
  }
  // 2.99 Kopplung ablegen: {keyHash, blob, ttlSec?}.
  // Rate-Limit pro IP nur im Isolate (wie oben ehrlich:
  // mehrere Isolates zaehlen getrennt). Kein Ueberschreiben
  // eines noch gueltigen Eintrags (409), damit niemand mit
  // bekanntem Hash den Blob austauschen kann.
  if (url.pathname === '/pair/create' && request.method === 'POST') {
    if (rateLimited('pair-create:' + pairIp(request), 20, 3600000))
      return json({ok: false, error: 'zu viele Versuche'}, 429);
    const r = await readJson(request, PAIR_BLOB_MAX + 4096);
    if (!r) return json({ok: false, error: 'kein JSON'}, 400);
    const keyHash = pairKeyHash(r.keyHash);
    if (!keyHash || !pairBlobOk(r.blob))
      return json({ok: false, error: 'Kopplung ungültig'}, 400);
    let ttlSec = PAIR_TTL_MAX;
    if (r.ttlSec != null) {
      if (typeof r.ttlSec !== 'number' ||
          !Number.isFinite(r.ttlSec))
        return json({ok: false, error: 'Kopplung ungültig'}, 400);
      // KV expirationTtl braucht mind. 60 s; max. 900 s.
      ttlSec = Math.min(PAIR_TTL_MAX,
        Math.max(60, Math.floor(r.ttlSec)));
    }
    const key = 'pair:' + keyHash;
    const raw = await kv.get(key);
    if (raw) {
      let old = null;
      try { old = JSON.parse(raw); } catch (e) { /* kaputt: ersetzen */ }
      if (old && old.exp > Date.now())
        return json({ok: false, error: 'Code schon vergeben'}, 409);
    }
    const exp = Date.now() + ttlSec * 1000;
    await kv.put(key, JSON.stringify({blob: r.blob, exp}),
      {expirationTtl: ttlSec});
    return json({ok: true, exp, ttlSec});
  }
  // 2.99 Kopplung abholen: {keyHash} -> {ok, blob} genau
  // einmal. Erst loeschen, dann antworten. Unbekannt und
  // abgelaufen sind nicht unterscheidbar (beide 404).
  // Strenges Rate-Limit gegen Code-Raten (Brute Force).
  if (url.pathname === '/pair/redeem' && request.method === 'POST') {
    if (rateLimited('pair-redeem:' + pairIp(request), 10, 3600000))
      return json({ok: false, error: 'zu viele Versuche'}, 429);
    const r = await readJson(request, 4096);
    if (!r) return json({ok: false, error: 'kein JSON'}, 400);
    const keyHash = pairKeyHash(r.keyHash);
    if (!keyHash)
      return json({ok: false, error: 'Kopplung ungültig'}, 400);
    const key = 'pair:' + keyHash;
    const raw = await kv.get(key);
    if (!raw)
      return json({ok: false,
        error: 'nicht gefunden oder abgelaufen'}, 404);
    let rec = null;
    try { rec = JSON.parse(raw); } catch (e) { /* kaputt: weg damit */ }
    await kv.delete(key);
    if (!rec || typeof rec.blob !== 'string' ||
        !(rec.exp > Date.now()))
      return json({ok: false,
        error: 'nicht gefunden oder abgelaufen'}, 404);
    return json({ok: true, blob: rec.blob});
  }
  return json({ok: false, error: 'nicht gefunden'}, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
