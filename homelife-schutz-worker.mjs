// Home Life Server-Schutz (nur Kopplung): Einmal-Code
// App <-> Browser / zweites Handy. Muster wie
// kartellkoenig-schutz /pair, aber größeres Paket, weil
// Home Life den Spielstand verschlüsselt mitgibt.
//
// Worker-Name: homelife-schutz
// URL: https://homelife-schutz.steffenruediger68.workers.dev
// KV-Binding: PAIRS (neu anlegen, siehe README-DEPLOY.md)
//
// Sicherheit: Der Server sieht nur den SHA-256-Hash des
// Einmal-Codes (Schlüssel) und das mit dem Code
// verschlüsselte Paket (AES-GCM, Schlüssel nur auf den
// Geräten). Nie Klartext, nie Spiele-ID, nie Geheimnis,
// nie Spielstand. Code: 16 Zeichen / 80 Bit Zufall,
// 10 Minuten gültig, Einlösen löscht sofort – danach
// ist der Code wertlos. Die Spiele-ID allein reicht nie.
const MAX_BLOB = 4000000; // verschlüsseltes Paket (Base64)
const rateBuckets = new Map();
function rateOk(key, limit, nowMs) {
  const minute = Math.floor(nowMs / 60000);
  const k = key + ':' + minute;
  const n = (rateBuckets.get(k) || 0) + 1;
  rateBuckets.set(k, n);
  if (rateBuckets.size > 10000) rateBuckets.clear();
  return n <= limit;
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'content-type': 'application/json',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'cache-control': 'no-store' } });
}
async function handlePair(request, kv, redeem) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BLOB + 8192)
    return json({ ok: false, error: 'zu groß' }, 413);
  let r;
  try { r = await request.json(); }
  catch (e) { return json({ ok: false, error: 'kein JSON' }, 400); }
  const keyHash = String((r && r.keyHash) || '');
  if (!/^[0-9a-f]{64}$/.test(keyHash))
    return json({ ok: false, error: 'Code ungültig' }, 400);
  const ip = request.headers.get('cf-connecting-ip') || '';
  // Einlösen großzügiger (Tippfehler), Erstellen enger.
  // 80-Bit-Code ist ohnehin nicht ratbar; Limit stoppt Spam
  // und KV-Schreibzugriffe im Free-Rahmen.
  if (ip && !rateOk('pair-' + (redeem ? 'r' : 'c') + ':' + ip,
      redeem ? 30 : 10, Date.now()))
    return json({ ok: false, error: 'zu viele Anfragen' }, 429);
  const key = 'pair:' + keyHash;
  if (redeem) {
    const blob = await kv.get(key);
    if (!blob)
      return json({ ok: false, error: 'nicht gefunden' }, 404);
    await kv.delete(key); // einmalig: sofort löschen
    return json({ ok: true, blob });
  }
  const blob = String(r.blob || '');
  if (!blob || blob.length > MAX_BLOB ||
      !/^[A-Za-z0-9+/=]+$/.test(blob))
    return json({ ok: false, error: 'Paket ungültig' }, 400);
  const ttl = Math.min(600, Math.max(60, Number(r.ttlSec) || 600));
  await kv.put(key, blob, { expirationTtl: ttl });
  return json({ ok: true, ttlSec: ttl });
}
export async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return json({ ok: true });
  const kv = env && env.PAIRS;
  if (!kv)
    return json({ ok: false,
      error: 'KV-Binding PAIRS fehlt' }, 500);
  if (url.pathname === '/health' && request.method === 'GET')
    return json({ ok: true, service: 'homelife-schutz',
      kv: true, features: ['pair'] });
  if (url.pathname === '/pair/create' &&
      request.method === 'POST')
    return handlePair(request, kv, false);
  if (url.pathname === '/pair/redeem' &&
      request.method === 'POST')
    return handlePair(request, kv, true);
  return json({ ok: false, error: 'nicht gefunden' }, 404);
}
export default {
  fetch(request, env) { return handle(request, env); }
};
