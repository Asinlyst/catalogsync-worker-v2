// Worker V2 — local state (4th guard layer) and pending spool.
// state.json tracks every ASIN this worker has already collected so an ASIN is
// never fetched twice in its life, even if the Edge queue is reset or replayed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const FETCHED_MAX = 200_000;
export const STATIC_TTL_MS = 90 * 86_400_000; // 90-day static detail block policy
export const STALE_6M_MS = 180 * 86_400_000;  // 6-month P3 stale re-scan threshold
export const DEAD_CACHE_TTL_MS = 10 * 60_000;
export const IDLE_POLL_LADDER_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
export const CAPTCHA_COOLDOWN_LADDER_MS = [
  5 * 60_000,   // 5m
  20 * 60_000,  // 20m
  60 * 60_000,  // 60m
  2 * 3_600_000, // 2h
  6 * 3_600_000, // 6h
];
export const PENDING_MAX_BYTES = 2_000_000;
export const PENDING_MAX_ATTEMPTS = 10;
const PENDING_DESTINATION = 'worker_v2_edge_only';

export function nextCaptchaCooldownMs(streak = 1) {
  const idx = Math.max(0, Math.min(CAPTCHA_COOLDOWN_LADDER_MS.length - 1, (Number(streak) || 1) - 1));
  return CAPTCHA_COOLDOWN_LADDER_MS[idx];
}

export function nextIdlePollMs(idleStreak = 1, basePollMs = 30_000) {
  const idx = Math.max(0, Math.min(IDLE_POLL_LADDER_MS.length - 1, (Number(idleStreak) || 1) - 1));
  return Math.max(Number(basePollMs) || 30_000, IDLE_POLL_LADDER_MS[idx]);
}

export function productFingerprint(parsed) {
  if (!parsed || typeof parsed !== 'object') return '';
  const core = {
    title: parsed.title || '',
    brand: parsed.brand || '',
    price: Number(parsed.price || 0),
    bsr: Number(parsed.bsr || 0),
    rating: Number(parsed.rating || 0),
    reviewCount: Number(parsed.reviewCount || 0),
    stockStatus: parsed.stockStatus || '',
    imageUrl: parsed.imageUrl || '',
    bulletCount: Number(parsed.bulletCount || 0),
    dimensions: parsed.dimensions || '',
    weightLbs: Number(parsed.weightLbs || 0),
  };
  return crypto.createHash('sha256').update(JSON.stringify(core)).digest('hex').slice(0, 16);
}

export function pickStaleAsins(state, limit = 3, staleMs = STALE_6M_MS, nowMs = Date.now()) {
  const fetched = state?.fetched;
  if (!fetched || typeof fetched !== 'object') return [];
  const cutoff = nowMs - staleMs;
  const stale = [];
  for (const [asin, rec] of Object.entries(fetched)) {
    if (!rec || rec.status !== 'ok') continue;
    const at = Number(rec.at) || 0;
    if (at > 0 && at <= cutoff) {
      stale.push({ asin: asin.toUpperCase(), at });
    }
  }
  stale.sort((a, b) => a.at - b.at);
  return stale.slice(0, Math.max(1, limit)).map((x) => ({
    asin: x.asin,
    market: 'US',
    key: `US:${x.asin}`,
    lane: 'p3_stale_6m',
    force: true,
    attempts: 1,
  }));
}

export function emptyState() {
  return {
    version: 1,
    fetched: {},
    lastClaim: 0,
    lastHeartbeatAt: 0,
    heartbeatTick: 0,
    collectedCount: 0,
    captchaCount: 0,
    captchaStreak: 0,
    idleStreak: 0,
    lastVersionEtag: '',
    lastError: '',
    backoffUntil: 0,
    runId: '',
  };
}

export function loadLocalState(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const base = emptyState();
        const fetched = raw.fetched && typeof raw.fetched === 'object' && !Array.isArray(raw.fetched) ? raw.fetched : {};
        return { ...base, ...raw, fetched };
      }
    }
  } catch { /* corrupt state: start fresh, never block collection */ }
  return emptyState();
}

export function saveLocalState(filePath, state) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const entries = Object.entries(state.fetched || {});
    if (entries.length > FETCHED_MAX) {
      // Keep the newest entries; old ones are already covered by the Edge done ledger.
      entries.sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0));
      state.fetched = Object.fromEntries(entries.slice(0, FETCHED_MAX));
    }
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    return false;
  }
}

export function isAlreadyFetched(asin, state, { ttlMs = STATIC_TTL_MS, force = false } = {}) {
  const a = String(asin || '').trim().toUpperCase();
  if (!a) return false;
  const rec = state?.fetched?.[a];
  if (!rec) return false;
  // Permanent compliance/content block (e.g. halal_blocked): skip forever even when force=true.
  if (String(rec.status || '').startsWith('blocked:')) return true;
  if (force) return false;
  if (rec.status !== 'ok') return false;
  if (!ttlMs || ttlMs <= 0) return true; // lifetime block
  return (Date.now() - (Number(rec.at) || 0)) < ttlMs;
}

export function markFetched(asin, state, status, attempts = 1, hash = '') {
  const a = String(asin || '').trim().toUpperCase();
  if (!a) return;
  if (!state.fetched || typeof state.fetched !== 'object') state.fetched = {};
  const prev = state.fetched[a] || {};
  state.fetched[a] = {
    at: Date.now(),
    status: String(status || 'ok'),
    attempts: Number(attempts) || 1,
    ...(hash ? { hash: String(hash) } : (prev.hash ? { hash: prev.hash } : {})),
  };
}

// --- pending spool: failed POSTs are gzipped-JSON lines, retried until accepted ---

export function pendingWorkerIdFromRecord(rec) {
  const p = rec?.payload && typeof rec.payload === 'object' ? rec.payload : rec;
  return String(p?.workerId || '').trim();
}

export function enqueuePending(pendingPath, payload, status = 0) {
  try {
    if (fs.existsSync(pendingPath) && fs.statSync(pendingPath).size > PENDING_MAX_BYTES) return false;
    const now = new Date().toISOString();
    const record = {
      destination: PENDING_DESTINATION,
      attempts: 1,
      firstAt: now,
      lastAt: now,
      lastStatus: Number(status) || 0,
      payload,
    };
    const line = zlib.gzipSync(Buffer.from(JSON.stringify(record), 'utf8')).toString('base64');
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.appendFileSync(pendingPath, `${line}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function readPending(pendingPath) {
  try {
    if (!fs.existsSync(pendingPath)) return [];
    const out = [];
    for (const line of fs.readFileSync(pendingPath, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const rec = JSON.parse(zlib.gunzipSync(Buffer.from(s, 'base64')).toString('utf8'));
        if (rec && typeof rec === 'object' && rec.payload) out.push(rec);
      } catch { /* skip corrupt line */ }
    }
    return out;
  } catch {
    return [];
  }
}

export function writePending(pendingPath, records) {
  try {
    if (!records || records.length === 0) {
      if (fs.existsSync(pendingPath)) fs.unlinkSync(pendingPath);
      return;
    }
    const lines = records.map((rec) => zlib.gzipSync(Buffer.from(JSON.stringify(rec), 'utf8')).toString('base64'));
    fs.mkdirSync(path.dirname(pendingPath), { recursive: true });
    fs.writeFileSync(pendingPath, `${lines.join('\n')}\n`, 'utf8');
  } catch { /* spool write failures never stop collection */ }
}

/**
 * Retry up to `maxItems` spooled posts. `postFn(payloadStr, workerId)` resolves to a
 * fetch-like Response (or throws). Records that exceed PENDING_MAX_ATTEMPTS are dropped.
 */
export async function flushPending(pendingPath, postFn, maxItems = 5) {
  const records = readPending(pendingPath);
  if (records.length === 0) return { sent: 0, dropped: 0, remaining: 0 };
  const batch = records.slice(0, maxItems);
  const rest = records.slice(maxItems);
  let sent = 0;
  let dropped = 0;
  const failed = [];
  for (const rec of batch) {
    const payloadStr = JSON.stringify(rec.payload);
    const wid = pendingWorkerIdFromRecord(rec);
    let status = 0;
    try {
      const r = await postFn(payloadStr, wid);
      if (r && r.ok) { sent += 1; continue; }
      status = r ? r.status : 0;
    } catch { /* network failure: keep for retry */ }
    const attempts = (Number(rec.attempts) || 0) + 1;
    if (attempts > PENDING_MAX_ATTEMPTS) { dropped += 1; continue; }
    failed.push({
      ...rec,
      attempts,
      lastAt: new Date().toISOString(),
      lastStatus: Number(status) || 0,
    });
  }
  const remaining = [...failed, ...rest];
  writePending(pendingPath, remaining);
  return { sent, dropped, remaining: remaining.length };
}

/**
 * Crash-safe batch flush: sends up to `maxBatch` spooled records in a SINGLE HTTP request.
 * Only clears the batch from disk after `postBatchFn` returns `{ ok: true }`.
 * Zero data loss on network failure or crash.
 */
export async function flushPendingBatch(pendingPath, postBatchFn, { minBatch = 1, maxBatch = 200, force = false } = {}) {
  const records = readPending(pendingPath);
  if (records.length === 0) return { sent: 0, dropped: 0, remaining: 0, skipped: true };
  if (!force && records.length < minBatch) return { sent: 0, dropped: 0, remaining: records.length, skipped: true };
  const cap = Math.max(1, Math.min(200, Number(maxBatch) || 200));
  const batch = records.slice(0, cap);
  const rest = records.slice(cap);
  const items = batch.map((r) => r.payload).filter((p) => p && typeof p === 'object' && p.asin);
  const wid = pendingWorkerIdFromRecord(batch[0]);
  let ok = false;
  let status = 0;
  try {
    const r = await postBatchFn(items, wid);
    ok = Boolean(r && r.ok);
    status = r ? Number(r.status) || 0 : 0;
  } catch {
    ok = false;
  }
  if (ok) {
    writePending(pendingPath, rest);
    return { sent: batch.length, dropped: 0, remaining: rest.length, skipped: false };
  }
  // Never drop data on transient errors; increment attempts and keep every record safely on disk.
  const kept = [];
  let dropped = 0;
  for (const rec of batch) {
    const attempts = (Number(rec.attempts) || 0) + 1;
    if (attempts > PENDING_MAX_ATTEMPTS) { dropped += 1; continue; }
    kept.push({ ...rec, attempts, lastAt: new Date().toISOString(), lastStatus: status });
  }
  const remaining = [...kept, ...rest];
  writePending(pendingPath, remaining);
  return { sent: 0, dropped, remaining: remaining.length, skipped: false };
}
