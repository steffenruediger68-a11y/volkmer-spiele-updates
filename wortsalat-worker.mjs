// Wortsalat Server-Schutz 4.42 — Cloudflare Worker (kostenlos).
// Highscores + Multiplayer laufen PARALLEL ueber Server und
// Handys (MQTT). Der Server prueft mit, der Handy-Weg bleibt
// Rueckfall: Faellt der Server aus, verliert niemand etwas.
// Auffaelligkeiten werden protokolliert, nie still ueberschrieben.
// KV sparsam: geschrieben wird nur bei verbesserter Bestzeit,
// bei einem Rennbericht und bei einer Auffaelligkeit.
// Keine Keys/Secrets im Client.
const VERSION = '4.42';
const ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const NONCE_RE = /^[A-Za-z0-9-]{8,80}$/;
const RACE_RE = /^[A-Za-z0-9:_-]{4,80}$/;
const GROUPS = ['kinder','tiere','essen','sport','welt','fantasie'];
const THEME_GROUP = {"Bluey":"kinder","Peppa Wutz":"kinder","Paw Patrol":"kinder","Feuerwehrmann Sam":"kinder","Bob der Baumeister":"kinder","Biene Maja":"kinder","Pumuckl":"kinder","Sesamstraße":"kinder","Benjamin Blümchen":"kinder","Bibi Blocksberg":"kinder","Yakari":"kinder","Conni":"kinder","Tiere":"tiere","Haustiere":"tiere","Bauernhof":"tiere","Dinosaurier":"tiere","Vögel":"tiere","Insekten":"tiere","Meer":"tiere","Natur":"tiere","Essen":"essen","Obst & Gemüse":"essen","Küche":"essen","Zuhause":"essen","Kleidung":"essen","Werkzeug":"essen","Sport":"sport","Fußball":"sport","Wintersport":"sport","Musik":"sport","Technik":"welt","Weltall":"welt","Körper":"welt","Schule":"welt","Fahrzeuge":"welt","Stadt":"welt","Länder":"welt","Wetter":"welt","Berufe":"welt","Garten":"welt","Märchen":"fantasie","Piraten":"fantasie","Ritter & Burgen":"fantasie","Weihnachten":"fantasie","Ostern":"fantasie","Geburtstag":"fantasie","Zirkus":"fantasie","Farben":"fantasie"};
const MIN_MS = { leicht: 8000, schwer: 20000 };
const MAX_MS = 2 * 60 * 60 * 1000;
const TIP_PENALTY_MS = 20000;
const RATE_MIN_GAP_MS = 5000;

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type' }
  });
}
function cleanText(s, max) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ')
    .trim().slice(0, max || 60);
}
async function logAnomaly(env, kind, detail) {
  // Eine Liste, max. 50, nur bei Auffaelligkeit geschrieben.
  try {
    const raw = await env.RANKING.get('anomalies');
    const list = raw ? JSON.parse(raw) : [];
    list.unshift({ ts: Date.now(), kind: kind,
      raceId: detail.raceId || '',
      names: (detail.names || []).slice(0, 4),
      note: cleanText(detail.note || '', 160) });
    await env.RANKING.put('anomalies',
      JSON.stringify(list.slice(0, 50)));
  } catch (e) { /* Protokoll darf nie den Spielweg stoeren */ }
}

async function handleResult(req, env) {
  let b;
  try { b = await req.json(); } catch (e) {
    return json({ ok: false, error: 'bad-json' }, 400); }
  const id = String(b.id || '').toUpperCase();
  const diff = b.diff;
  const ms = Math.round(Number(b.ms) || 0);
  const hints = Math.round(Number(b.hints) || 0);
  const theme = cleanText(b.theme || b.category || '', 40);
  const group = String(b.groupKey || b.group || '');
  const number = Math.round(Number(b.number) || 0);
  const nonce = String(b.nonce || '');
  const name = cleanText(b.name || 'Spieler', 24) || 'Spieler';
  const bad = (why) => json({ ok: false, error: why }, 400);
  if (!ID_RE.test(id)) return bad('bad-id');
  if (diff !== 'leicht' && diff !== 'schwer') return bad('bad-diff');
  if (!NONCE_RE.test(nonce)) return bad('bad-nonce');
  if (!(theme in THEME_GROUP)) return bad('bad-theme');
  if (THEME_GROUP[theme] !== group) return bad('bad-group');
  if (number < 1 || number > 25) return bad('bad-number');
  if (hints < 0 || hints > 2) return bad('bad-hints');
  if (ms < MIN_MS[diff] || ms > MAX_MS) {
    await logAnomaly(env, 'result-implausible',
      { names: [name], note: diff + ' ' + ms + 'ms ' + theme });
    return bad('implausible-time');
  }
  if (ms - hints * TIP_PENALTY_MS < MIN_MS[diff] - TIP_PENALTY_MS)
    return bad('implausible-time');
  const key = 'best:' + diff + ':' + id;
  const raw = await env.RANKING.get(key);
  const rec = raw ? JSON.parse(raw)
    : { id: id, diff: diff, best: null, cats: {}, nonces: [],
        lastCountedAt: 0 };
  if ((rec.nonces || []).includes(nonce))
    return json({ ok: false, error: 'replay', counted: false }, 409);
  const now = Date.now();
  if (rec.lastCountedAt && now - rec.lastCountedAt < RATE_MIN_GAP_MS)
    return json({ ok: false, error: 'rate-limit' }, 429);
  const entry = { id: id, name: name, ms: ms, hints: hints,
    category: theme, groupKey: group, number: number,
    date: new Date(now).toISOString().slice(0, 10),
    version: cleanText(b.version || '', 12), serverChecked: true };
  const oldBest = rec.best;
  const oldCat = rec.cats[group];
  const improves = !oldBest || ms < oldBest.ms ||
    !oldCat || ms < oldCat.ms;
  if (!improves)
    return json({ ok: true, counted: false,
      best: oldBest ? oldBest.ms : null });
  if (oldBest && ms < oldBest.ms * 0.4) {
    // Riesiger Sprung: protokollieren, ehrlichen Eintrag nicht
    // still ueberschreiben — der neue Wert wird markiert gezaehlt,
    // die Auffaelligkeit bleibt sichtbar im Protokoll.
    await logAnomaly(env, 'result-big-jump',
      { names: [name],
        note: diff + ' ' + oldBest.ms + 'ms -> ' + ms + 'ms' });
    entry.flagged = true;
  }
  if (!oldBest || ms < oldBest.ms) rec.best = entry;
  else if (rec.best.name !== name) rec.best.name = name;
  if (!oldCat || ms < oldCat.ms) rec.cats[group] = entry;
  rec.nonces = (rec.nonces || []).concat([nonce]).slice(-20);
  rec.lastCountedAt = now;
  await env.RANKING.put(key, JSON.stringify(rec));
  return json({ ok: true, counted: true, best: rec.best.ms,
    flagged: !!entry.flagged });
}

async function handleRanking(url, env) {
  const diff = url.searchParams.get('diff');
  const group = url.searchParams.get('group') || '';
  if (diff !== 'leicht' && diff !== 'schwer')
    return json({ ok: false, error: 'bad-diff' }, 400);
  if (group && !GROUPS.includes(group))
    return json({ ok: false, error: 'bad-group' }, 400);
  const listed = await env.RANKING.list(
    { prefix: 'best:' + diff + ':', limit: 1000 });
  const entries = [];
  for (const k of listed.keys) {
    const raw = await env.RANKING.get(k.name);
    if (!raw) continue;
    try {
      const rec = JSON.parse(raw);
      const e = group ? (rec.cats || {})[group] : rec.best;
      if (e) entries.push(e);
    } catch (err) { /* kaputter Eintrag wird uebersprungen */ }
  }
  entries.sort((a, b) => a.ms - b.ms);
  return json({ ok: true, serverChecked: true, diff: diff,
    group: group, entries: entries.slice(0, 100) });
}

function cleanStanding(p, totalWords) {
  if (!p || typeof p !== 'object') return null;
  const id = String(p.id || '').toUpperCase();
  if (!ID_RE.test(id)) return null;
  const place = Math.round(Number(p.place) || 0);
  const found = Math.round(Number(p.found) || 0);
  const finishMs = Math.round(Number(p.finishMs) || 0);
  if (place < 0 || place > 4) return null;
  if (found < 0 || found > totalWords) return null;
  if (finishMs && (finishMs < 5000 || finishMs > MAX_MS)) return null;
  return { id: id, name: cleanText(p.name || 'Spieler', 24),
    place: place, found: found, finishMs: finishMs,
    hints: Math.max(0, Math.min(2, Math.round(Number(p.hints) || 0))),
    unfinished: !!p.unfinished, left: !!p.left };
}

async function handleRace(req, env) {
  let b;
  try { b = await req.json(); } catch (e) {
    return json({ ok: false, error: 'bad-json' }, 400); }
  const raceId = String(b.raceId || '');
  const reporter = String(b.id || '').toUpperCase();
  const diff = b.diff === 'schwer' ? 'schwer' : 'leicht';
  const totalWords = diff === 'schwer' ? 12 : 6;
  if (!RACE_RE.test(raceId) || !ID_RE.test(reporter))
    return json({ ok: false, error: 'bad-race' }, 400);
  if (!Array.isArray(b.standings) || b.standings.length < 2 ||
      b.standings.length > 4)
    return json({ ok: false, error: 'bad-standings' }, 400);
  const standings = b.standings.map(
    (p) => cleanStanding(p, totalWords));
  if (standings.some((p) => !p) ||
      !standings.some((p) => p.id === reporter))
    return json({ ok: false, error: 'bad-standings' }, 400);
  const key = 'race:' + raceId;
  const raw = await env.RANKING.get(key);
  const rec = raw ? JSON.parse(raw)
    : { raceId: raceId, diff: diff, reports: {}, anomalies: [] };
  const report = { reporter: reporter,
    name: cleanText(b.name || 'Spieler', 24),
    standings: standings, ts: Date.now() };
  const prev = rec.reports[reporter];
  if (prev) {
    const same = JSON.stringify(prev.standings) ===
      JSON.stringify(standings);
    if (same)
      return json({ ok: false, error: 'duplicate',
        counted: false }, 409);
    rec.anomalies.push('same-player-different-report');
    await env.RANKING.put(key, JSON.stringify(rec),
      { expirationTtl: 60 * 60 * 24 * 30 });
    await logAnomaly(env, 'race-same-player-different-report',
      { raceId: raceId, names: [report.name] });
    return json({ ok: true, counted: false, anomaly: true });
  }
  // Vergleich mit Berichten der Mitspieler: Sieger, Plaetze,
  // Zeiten muessen uebereinstimmen, sonst Auffaelligkeit.
  const anomalies = [];
  const winnerOf = (st) => {
    const w = st.filter((p) => p.place === 1)[0];
    return w ? w.id : '';
  };
  for (const otherId of Object.keys(rec.reports)) {
    const other = rec.reports[otherId].standings;
    if (winnerOf(other) !== winnerOf(standings))
      anomalies.push('different-winner');
    for (const p of standings) {
      const q = other.filter((x) => x.id === p.id)[0];
      if (!q) { anomalies.push('player-missing'); continue; }
      if (q.place !== p.place) anomalies.push('different-place');
      if (Math.abs((q.finishMs || 0) - (p.finishMs || 0)) > 2000)
        anomalies.push('different-time');
      if (q.found !== p.found) anomalies.push('different-found');
    }
  }
  rec.reports[reporter] = report;
  const uniq = [...new Set(anomalies)];
  if (uniq.length) rec.anomalies = rec.anomalies.concat(uniq);
  await env.RANKING.put(key, JSON.stringify(rec),
    { expirationTtl: 60 * 60 * 24 * 30 });
  if (uniq.length)
    await logAnomaly(env, 'race-' + uniq.join(','),
      { raceId: raceId,
        names: standings.map((p) => p.name) });
  return json({ ok: true, counted: true,
    reports: Object.keys(rec.reports).length,
    anomaly: uniq.length > 0, anomalies: uniq });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return json({ ok: true });
    if (!env.RANKING)
      return json({ ok: false, error: 'kv-missing' }, 500);
    if (url.pathname === '/health')
      return json({ ok: true, service: 'wortsalat-schutz',
        version: VERSION, kv: true });
    if (url.pathname === '/result' && req.method === 'POST')
      return handleResult(req, env);
    if (url.pathname === '/ranking' && req.method === 'GET')
      return handleRanking(url, env);
    if (url.pathname === '/race' && req.method === 'POST')
      return handleRace(req, env);
    if (url.pathname === '/anomalies' && req.method === 'GET') {
      const raw = await env.RANKING.get('anomalies');
      const list = raw ? JSON.parse(raw) : [];
      return json({ ok: true, count: list.length,
        anomalies: list.slice(0, 20) });
    }
    return json({ ok: false, error: 'not-found' }, 404);
  }
};
