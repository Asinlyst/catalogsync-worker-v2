// Worker V2 — Edge auth + endpoint clients.
// HMAC-SHA256(secret, `${timestamp}.${rawBodyText}`) with X-Worker-Id, X-Timestamp, X-Signature.
// Mirrors verifyWorkerAuth() in cloudflare/ingest-worker/src/index.mjs.
import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const DEFAULT_EDGE_BASE = 'https://api.catalogsync.xyz';
const REQUEST_TIMEOUT_MS = 15_000;

export async function registerWorker(baseUrl, hostname = '', platform = process.platform) {
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/worker-v2/register`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostname: String(hostname || '').slice(0, 32), platform: String(platform || '').slice(0, 24) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.workerId || !data?.secret) {
    return { ok: false, status: res.status, error: String(data?.error || `HTTP ${res.status}`) };
  }
  return { ok: true, workerId: String(data.workerId), secret: String(data.secret), active: data.active !== false, status: String(data.status || 'active') };
}

export function buildEdgeAuthHeaders(bodyStr = '', workerId = '', secret = '', nowMs = Date.now()) {
  const wid = String(workerId || '').trim().slice(0, 80);
  const sec = String(secret || '').trim();
  const headers = {};
  if (wid) headers['X-Worker-Id'] = wid;
  if (sec && wid) {
    const ts = String(nowMs);
    const sig = crypto.createHmac('sha256', sec).update(`${ts}.${bodyStr}`).digest('hex');
    headers['X-Timestamp'] = ts;
    headers['X-Signature'] = sig;
  }
  return headers;
}

async function fetchWithTimeout(url, options = {}, ms = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

export function compactPayload(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

export async function claimJobs(baseUrl, workerId, secret, limit = 3, market = 'US') {
  const qs = new URLSearchParams({
    workerId: String(workerId || ''),
    lane: 'detail',
    market,
    limit: String(Math.max(1, Math.min(8, Number(limit) || 3))),
  });
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/urgent-queue/claim?${qs.toString()}`;
  // GET has an empty raw body, so the HMAC signs `${ts}.`.
  const headers = buildEdgeAuthHeaders('', workerId, secret);
  const res = await fetchWithTimeout(url, { method: 'GET', headers });
  if (!res.ok) return { ok: false, status: res.status, jobs: [], error: await res.text().catch(() => '') };
  const json = await res.json().catch(() => ({}));
  const rawList = Array.isArray(json?.items) ? json.items : (Array.isArray(json?.jobs) ? json.jobs : []);
  const jobs = rawList
    .filter((j) => j && /^[A-Z0-9]{10}$/.test(String(j.asin || '').toUpperCase()) && String(j.reason || '') !== 'history_needed')
    .filter((j) => String(j.marketplace || j.market || 'US').toUpperCase() === market) // an Edge that does not know the country yet
    .map((j) => ({
      ...j,
      asin: String(j.asin).toUpperCase(),
      market: String(j.marketplace || j.market || 'US').toUpperCase(),
      key: String(j.key || `${String(j.marketplace || j.market || 'US').toUpperCase()}:${String(j.asin).toUpperCase()}`),
    }));
  return {
    ok: true,
    status: res.status,
    jobs,
    lane: json?.lane || 'detail',
    totalPending: Number(json?.totalPending || 0),
    sourceRankMap: json?.sourceRankMap || null,
  };
}

export async function completeJob(baseUrl, body, workerId, secret) {
  const market = String(body?.market || 'US').toUpperCase();
  const asin = String(body?.asin || '').toUpperCase();
  const keys = Array.isArray(body?.keys) && body.keys.length > 0
    ? body.keys.map((k) => String(k).trim()).filter(Boolean)
    : (asin ? [`${market}:${asin}`] : []);
  const payload = { keys };
  const bodyStr = JSON.stringify(payload);
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/urgent-queue/complete`;
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...buildEdgeAuthHeaders(bodyStr, workerId, secret),
    },
    body: bodyStr,
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

export async function postProduct(baseUrl, body, workerId, secret) {
  const compacted = compactPayload({
    ...body,
    sourceChannel: 'worker_v2',
    sourceRank: 4,
    workerId: String(workerId || ''),
  });
  const bodyStr = JSON.stringify(compacted);
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/worker-ingest`;
  // HMAC is computed over the UNCOMPRESSED JSON; the body is then gzipped on the wire.
  const headers = {
    'Content-Type': 'application/json',
    'Content-Encoding': 'gzip',
    ...buildEdgeAuthHeaders(bodyStr, workerId, secret),
  };
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers,
    body: zlib.gzipSync(Buffer.from(bodyStr, 'utf8')),
  }, 25_000);
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok && json?.ok !== false, status: res.status, json };
}

export async function postProductBatch(baseUrl, items, workerId, secret) {
  // One upload is one country. After a change of country some pages of the old one can still be waiting.
  const real = (Array.isArray(items) ? items : []).filter((item) => item && typeof item === 'object' && item.asin);
  const countries = [...new Set(real.map((it) => String(it.marketplace || 'US').toUpperCase()))];
  if (countries.length > 1) {
    let last = { ok: true, status: 200, json: { ok: true } };
    for (const c of countries) { last = await postProductBatch(baseUrl, real.filter((it) => String(it.marketplace || 'US').toUpperCase() === c), workerId, secret); if (!last.ok) return last; }
    return last;
  }
  const clean = real
    .map((item) => compactPayload({ ...item, sourceChannel: 'worker_v2', sourceRank: 4, workerId: String(workerId || '') }))
    .slice(0, 200);
  if (clean.length === 0) return { ok: true, status: 200, json: { ok: true, accepted: 0 } };
  const bodyStr = JSON.stringify({
    kind: 'product',
    sourceChannel: 'worker_v2',
    sourceRank: 4,
    workerId: String(workerId || ''),
    marketplace: countries[0] || 'US',
    items: clean,
  });
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/worker-ingest`;
  const headers = {
    'Content-Type': 'application/json',
    'Content-Encoding': 'gzip',
    ...buildEdgeAuthHeaders(bodyStr, workerId, secret),
  };
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers,
    body: zlib.gzipSync(Buffer.from(bodyStr, 'utf8')),
  }, 30_000);
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok && json?.ok !== false, status: res.status, json };
}

/** The worker says who it is, so that a new version can first go to one computer. */
export async function fetchVersionInfo(baseUrl, prevEtag = '', workerId = '') {
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/worker-v2/version`;
  const headers = { ...(prevEtag ? { 'If-None-Match': String(prevEtag) } : {}), ...(workerId ? { 'X-Worker-Id': String(workerId).slice(0, 80) } : {}) };
  const res = await fetchWithTimeout(url, { method: 'GET', headers }, 8_000);
  if (res.status === 304) return { notModified: true, etag: prevEtag };
  if (!res.ok) return null;
  const json = await res.json().catch(() => null);
  if (!json || !json.version || !json.url) return null;
  return {
    version: String(json.version),
    url: String(json.url),
    sha256: String(json.sha256 || ''),
    ...(json.rolloutPct !== undefined ? { rolloutPct: Number(json.rolloutPct) } : {}),
    updatedAt: json.updatedAt ? String(json.updatedAt) : null,
    etag: res.headers.get('etag') || '',
  };
}

/** The last lines of the log, for the owner. True when they arrived. */
export async function postLog(baseUrl, body, workerId, secret) {
  try {
    const text = JSON.stringify(body);
    const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/worker-v2/log`;
    const res = await fetchWithTimeout(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...buildEdgeAuthHeaders(text, workerId, secret) }, body: text });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchDeadAsins(baseUrl) {
  try {
    const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/dead-asins`;
    const res = await fetchWithTimeout(url, { method: 'GET' }, 8_000);
    if (!res.ok) return [];
    const json = await res.json().catch(() => ({}));
    return Array.isArray(json?.keys) ? json.keys.map((k) => String(k || '').trim().toUpperCase()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export async function reportDeadAsins(baseUrl, keys, workerId, secret) {
  const clean = Array.isArray(keys) ? keys.map((k) => String(k || '').trim().toUpperCase()).filter((k) => /^[A-Z]{2}:[A-Z0-9]{10}$/.test(k)).slice(0, 40) : [];
  if (clean.length === 0) return { ok: true, added: 0 };
  const bodyStr = JSON.stringify({ keys: clean });
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/dead-asins`;
  try {
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...buildEdgeAuthHeaders(bodyStr, workerId, secret),
      },
      body: bodyStr,
    }, 10_000);
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  } catch {
    return { ok: false, status: 0, json: {} };
  }
}

/**
 * Read-only P2 candidate source from Render V2 live feed (`channel=render_v2`).
 * Requires a bearer secret (read-only); returns [] gracefully if unavailable.
 */
export async function fetchRenderV2Candidates(baseUrl, bearerSecret = '', limit = 40) {
  const sec = String(bearerSecret || '').trim();
  if (!sec) return [];
  const lim = Math.max(1, Math.min(100, Number(limit) || 40));
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/live-feed?channel=render_v2&limit=${lim}`;
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: { Authorization: `Bearer ${sec}` } }, 10_000);
    if (!res.ok) return [];
    const json = await res.json().catch(() => ({}));
    const latest = Array.isArray(json?.latest) ? json.latest : [];
    return latest
      .filter((r) => r && String(r.marketplace || '').toUpperCase() === 'US' && /^[A-Z0-9]{10}$/.test(String(r.asin || '').toUpperCase()))
      .filter((r) => Number(r.offer_cents || 0) >= 300) // selective filter: price >= $3
      .map((r) => ({
        asin: String(r.asin).toUpperCase(),
        market: 'US',
        key: `US:${String(r.asin).toUpperCase()}`,
        lane: 'p2_render_v2',
        attempts: 1,
        offerCents: Number(r.offer_cents || 0),
      }));
  } catch {
    return [];
  }
}

/**
 * Read-only P2 candidate source via Worker V2 HMAC (`GET /worker-v2/candidates`).
 * Works on PCs without any master readToken; returns [] gracefully if unavailable.
 */
export async function fetchWorkerV2Candidates(baseUrl, workerId, secret, limit = 40, market = 'US') {
  const wid = String(workerId || '').trim();
  const sec = String(secret || '').trim();
  if (!wid || !sec) return [];
  const lim = Math.max(1, Math.min(200, Number(limit) || 40));
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/worker-v2/candidates?v=2&limit=${lim}&market=${market}`;
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: buildEdgeAuthHeaders('', wid, sec) }, 10_000);
    if (!res.ok) return [];
    const json = await res.json().catch(() => ({}));
    const list = Array.isArray(json?.candidates) ? json.candidates : [];
    return list
      .filter((r) => r && String(r.market || r.marketplace || '').toUpperCase() === market && /^[A-Z0-9]{10}$/.test(String(r.asin || '').toUpperCase()))
      .filter((r) => {
        // Archive and variation ASINs come without a known price; a known price below $3 is still skipped.
        const cents = Number(r.offerCents ?? r.offer_cents ?? 0);
        return cents >= 300 || (cents === 0 && Boolean(r.lane));
      })
      .map((r) => {
        const asin = String(r.asin).toUpperCase();
        return {
          asin,
          market,
          key: `${market}:${asin}`,
          lane: 'p2_render_v2',
          attempts: 1,
          offerCents: Number(r.offerCents ?? r.offer_cents ?? 0),
          ...(r.lane ? { from: String(r.lane) } : {}),
          ...(r.force === true ? { force: true } : {}),
        };
      });
  } catch {
    return [];
  }
}

export async function fetchWorkerV2Controls(baseUrl, workerId, secret) {
  const wid = String(workerId || '').trim();
  if (!wid || !secret) return null;
  const url = `${String(baseUrl || DEFAULT_EDGE_BASE).replace(/\/+$/, '')}/controls/worker-v2/${encodeURIComponent(wid)}`;
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers: buildEdgeAuthHeaders('', wid, secret) }, 8_000);
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return json?.ok && json?.controls ? json.controls : null;
  } catch {
    return null;
  }
}

export async function reportHeartbeat(baseUrl, body, workerId, secret) {
  try {
    const payload = {
      kind: 'heartbeat',
      sourceChannel: 'worker_v2',
      workerId: String(workerId || ''),
      marketplace: 'US',
      ...body,
    };
    return await postProduct(baseUrl, payload, workerId, secret);
  } catch {
    return { ok: false, status: 0, json: {} };
  }
}
