#!/usr/bin/env node
// Worker V2 — US full-detail collector (independent of the PC worker and Render V2).
//
// Loop: lock -> version check -> claim us_detail -> local-skip -> fetch amazon.com/dp/<ASIN>
//       -> identity re-verify -> parse full detail -> validate -> ingest (high trust)
//       -> complete ok -> mark local state -> flush pending -> save state -> heartbeat.
//
// Hard pins: AMAZON_HOST = www.amazon.com, marketplace = US, workerId = wv2-<hostname>.
// Auth: WORKER_SECRET env (or worker.config.json workerSecret) -> X-Worker-Id/X-Timestamp/X-Signature.
//
// Usage:
//   node worker-v2/worker.mjs                 # live loop
//   node worker-v2/worker.mjs --once          # one claim/process cycle then exit
//   node worker-v2/worker.mjs --dry --asins=B0...,B0...   # live fetch, NO edge POSTs, print JSON lines
//   node worker-v2/worker.mjs --dry --asins-file=<path>
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { AMAZON_HOST, ASIN_RE, ISBN10_RE, parseProductPage, extractCanonicalAsin, NOT_FOUND_RE } from './lib/parser.js';
import { validateProduct, validateIdentity, isPriceAnomaly, isHalalBlocked } from './lib/validator.js';
import {
  loadLocalState, saveLocalState, isAlreadyFetched, markFetched, enqueuePending, flushPending, flushPendingBatch,
  nextCaptchaCooldownMs, nextIdlePollMs, productFingerprint, pickStaleAsins, DEAD_CACHE_TTL_MS,
} from './lib/state.js';
import {
  DEFAULT_EDGE_BASE, compactPayload, claimJobs, completeJob, postProduct, postProductBatch, fetchVersionInfo,
  reportHeartbeat, fetchDeadAsins, reportDeadAsins, fetchWorkerV2Candidates, fetchRenderV2Candidates, fetchWorkerV2Controls,
  registerWorker,
} from './lib/auth.js';
import { fetchAmazon, productUrl } from './lib/network.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MARKET = 'US';
export const WORKER_VERSION = '1.3.0';
/** So many pages in a row without a product: the site shows something else to this line, and going on makes it worse. Right after a block, two are enough. */
const EMPTY_PAGES_MAX = 3;
const ASK_EVERY_MS = 120_000;

export function defaultDataDir() {
  if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'CatalogSyncWorkerV2');
}

export function makeWorkerId() {
  const host = String(os.hostname() || 'pc').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 20) || 'pc';
  return `wv2-${host}`;
}

export function workerPaths(dataDir = defaultDataDir()) {
  return {
    dataDir,
    state: path.join(dataDir, 'state.json'),
    lock: path.join(dataDir, 'worker.lock'),
    log: path.join(dataDir, 'worker.log'),
    pending: path.join(dataDir, 'pending.jsonl'),
    config: path.join(dataDir, 'worker.config.json'),
  };
}

export function loadConfig(paths) {
  let file = {};
  try {
    if (fs.existsSync(paths.config)) file = JSON.parse(fs.readFileSync(paths.config, 'utf8')) || {};
  } catch { file = {}; }
  return {
    workerName: String(process.env.WORKER_NAME || file.workerName || makeWorkerId()).trim(),
    workerSecret: String(process.env.WORKER_SECRET || file.workerSecret || '').trim(),
    readToken: String(process.env.RV2_READ_TOKEN || file.readToken || '').trim(),
    edgeBase: String(process.env.EDGE_BASE || file.edgeBase || DEFAULT_EDGE_BASE).trim(),
    batchSize: Math.max(1, Math.min(20, Number(file.batchSize) || (process.env.RENDER ? 3 : 5))),
    batchUploadSize: Math.max(1, Math.min(200, Number(process.env.BATCH_UPLOAD_SIZE || file.batchUploadSize) || (process.env.RENDER ? 40 : 100))), // every upload is one storage write
    batchFlushMs: Math.max(60_000, Number(process.env.BATCH_FLUSH_MS || file.batchFlushMs) || (process.env.RENDER ? 300_000 : 600_000)),
    fetchDelayMs: Math.max(0, Number(file.fetchDelayMs ?? 5000)),
    pollMs: Math.max(5_000, Number(file.pollMs) || 30_000),
    maxAttempts: Math.max(1, Number(file.maxAttempts) || 3),
    logLevel: String(file.logLevel || 'info'),
    versionCheckEveryMs: Math.max(60_000, Number(file.versionCheckEveryMs) || 10 * 60_000),
    enableP2: process.env.ENABLE_P2 !== '0' && file.enableP2 !== false,
    enableP3: process.env.ENABLE_P3 !== '0' && file.enableP3 !== false,
    dryRun: process.env.DRY_RUN === '1' || Boolean(file.dryRun),
  };
}

export function appendLog(paths, line) {
  try {
    fs.mkdirSync(paths.dataDir, { recursive: true });
    try {
      if (fs.existsSync(paths.log) && fs.statSync(paths.log).size > 200_000) {
        fs.renameSync(paths.log, `${paths.log}.1`);
      }
    } catch { /* rotation failure ignored */ }
    const formatted = `${new Date().toISOString()} ${line}`;
    fs.appendFileSync(paths.log, `${formatted}\n`, 'utf8');
    if (process.env.RENDER) console.log(formatted);
  } catch { /* never stop collection on log failure */ }
}

export function acquireLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    if (fs.existsSync(lockPath)) {
      const oldPid = Number(fs.readFileSync(lockPath, 'utf8').trim());
      if (oldPid && oldPid !== process.pid) {
        try { process.kill(oldPid, 0); return { ok: false, pid: oldPid }; } catch { /* dead */ }
      }
    }
  } catch { /* unreadable stale lock */ }
  fs.writeFileSync(lockPath, String(process.pid), 'utf8');
  return { ok: true, pid: process.pid };
}

export function releaseLock(lockPath) {
  try {
    if (fs.existsSync(lockPath) && Number(fs.readFileSync(lockPath, 'utf8').trim()) === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch { /* ignore */ }
}

export function localSha256() {
  return crypto.createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pageGapMs = (cfg, pages) => Math.min(60_000, Math.max(0, Number(cfg.fetchDelayMs) || 0) / Math.max(1, pages));

/** At the fastest speeds the next page is asked for before the last one is here: a page takes about 2.6 s to come, and waiting for it was most of the time. */
const PAGES_AT_ONCE = 3;
const PAGES_A_ROUND = 12;
/** The time between the starts of two pages; 0 means one after another. After a block it goes one by one until a product comes again. */
export function pageEveryMs(cfg, state = {}) {
  const ms = Number(cfg.fetchDelayMs) || 0;
  return ms >= 1000 && ms < 2500 && !state.captchaStreak && !state.emptyStreak ? ms : 0;
}

/** Answers each job in its turn, with never more than PAGES_AT_ONCE on the way. */
export async function* sideBySide(jobs, ctx, every) {
  const nap = ctx.sleep || sleep;
  const onTheWay = [];
  let next = 0;
  while (next < jobs.length || onTheWay.length > 0) {
    while (next < jobs.length && onTheWay.length < PAGES_AT_ONCE && !ctx.stopping) {
      const due = Number(ctx.lastPageAt || 0) + every - Date.now();
      if (due > 0) {
        const first = await Promise.race([nap(due), ...onTheWay.slice(0, 1).map((w) => w.out.then(() => 'here'))]);
        if (first === 'here') break;
      }
      ctx.lastPageAt = Date.now();
      const job = jobs[next];
      next += 1;
      onTheWay.push({ job, out: processJob(job, ctx).catch((err) => ({ status: 'retry', reason: String(err?.message || err).slice(0, 80) })) });
    }
    const w = onTheWay.shift();
    if (!w) return; // told to stop
    const out = await w.out;
    if (out.status === 'skipped' && onTheWay.length === 0) ctx.lastPageAt = 0; // no page was asked for
    yield [w.job, out];
  }
}

async function* oneByOne(jobs, ctx) {
  let waits = false;
  for (const job of jobs) {
    // The wait is spread over the pages, instead of three at once and then a pause.
    if (waits) await (ctx.sleep || sleep)(pageGapMs(ctx.cfg, jobs.length));
    const out = await processJob(job, ctx);
    waits = out.status !== 'skipped';
    yield [job, out];
  }
}

/** Build the compact /worker-ingest product body for a validated parse (full static detail, sourceRank: 4). */
export function buildIngestBody(parsed, workerId) {
  return compactPayload({
    ...parsed,
    sourceChannel: 'worker_v2',
    sourceRank: 4,
    workerId,
    workerVersion: WORKER_VERSION,
    kind: 'product',
  });
}

/**
 * Process one claimed job: fetch, verify, parse, validate.
 * Returns { status: 'ok'|'captcha'|'failed_final'|'retry'|'skipped', reason?, parsed?, ingestBody? }.
 * Pure network + parsing; no edge writes (caller handles ingest/complete/pending/state).
 */
export async function processJob(job, ctx) {
  const asin = String(job?.asin || '').trim().toUpperCase();
  const market = String(job?.market || MARKET).toUpperCase();
  const maxAttempts = Number(ctx.cfg.maxAttempts) || 3;
  const attempts = Number(job?.attempts) || 1;
  if (market !== MARKET) return { status: 'failed_final', reason: 'market_not_us' };
  if (!ASIN_RE.test(asin) || ISBN10_RE.test(asin)) return { status: 'failed_final', reason: 'invalid_asin' };
  const key = `${market}:${asin}`;
  if (ctx.deadSet?.has(key)) return { status: 'skipped', reason: 'dead_asin' };
  if (isAlreadyFetched(asin, ctx.state, { force: Boolean(job?.force) })) return { status: 'skipped', reason: 'already_fetched' };
  if (ctx.claimedThisRun?.has(asin)) return { status: 'skipped', reason: 'duplicate_in_batch' };
  ctx.claimedThisRun?.add(asin);

  const url = productUrl(asin);
  const res = await ctx.fetchAmazon(url, ctx.netState);
  if (res.blocked) {
    return { status: 'captcha', reason: res.status === 'captcha' ? 'captcha' : `http_${res.status}` };
  }
  if (res.status !== 200 || !res.html) {
    return { status: attempts >= maxAttempts ? 'failed_final' : 'retry', reason: `http_${res.status || 0}` };
  }
  if (NOT_FOUND_RE.test(res.html) && !/id="productTitle"/i.test(res.html)) {
    return { status: 'failed_final', reason: 'not_found' };
  }
  const canonicalUrlAsin = extractCanonicalAsin(res.finalUrl) || asin;
  const parsed = parseProductPage(res.finalUrl, res.html);
  if (!parsed) return { status: attempts >= maxAttempts ? 'failed_final' : 'retry', reason: 'no_product_title' };

  const idCheck = validateIdentity(asin, canonicalUrlAsin, parsed.title);
  if (!idCheck.ok) {
    // Redirect to a different ASIN is a definitive mismatch, not a transient failure.
    return { status: 'failed_final', reason: idCheck.reason };
  }
  parsed.asin = asin;
  parsed.marketplace = MARKET;
  parsed.sourceUrl = url;
  parsed.fetchedAt = new Date().toISOString();

  const priorCents = Number(ctx.priorPriceCentsByAsin?.get(asin)) || 0;
  if (priorCents > 0 && isPriceAnomaly(parsed, priorCents)) {
    return { status: 'failed_final', reason: 'price_anomaly', parsed };
  }
  const val = validateProduct(parsed);
  if (!val.ok) {
    return { status: 'failed_final', reason: `invalid:${val.flags.join(',')}`, flags: val.flags, parsed };
  }
  return { status: 'ok', parsed, ingestBody: buildIngestBody(parsed, ctx.workerId) };
}

/** Only forward: a worker newer than the published file stays as it is. */
export function isNewer(remote, local = WORKER_VERSION) {
  const [a, b] = [remote, local].map((v) => String(v || '').split('.').map((n) => Number(n) || 0));
  for (let i = 0; i < 3; i += 1) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
}

/** Check /worker-v2/version with ETag/304 caching; returns { updateAvailable, remote }. Never throws. */
export async function checkVersion(ctx) {
  try {
    const prevEtag = String(ctx.state?.lastVersionEtag || '');
    const remote = await fetchVersionInfo(ctx.cfg.edgeBase, prevEtag);
    if (!remote || remote.notModified) return { updateAvailable: false, remote: null };
    if (remote.etag && ctx.state) ctx.state.lastVersionEtag = remote.etag;
    const localSha = localSha256();
    const updateAvailable = Boolean(isNewer(remote.version) && remote.sha256 && remote.sha256.toLowerCase() !== localSha.toLowerCase());
    return { updateAvailable, remote, localSha };
  } catch {
    return { updateAvailable: false, remote: null };
  }
}

export async function refreshDeadAsinCache(ctx) {
  const now = Date.now();
  if (ctx.deadSet && now - Number(ctx.deadFetchedAt || 0) < DEAD_CACHE_TTL_MS) return ctx.deadSet;
  const fn = ctx.fetchDeadAsins || fetchDeadAsins;
  const keys = await fn(ctx.cfg.edgeBase).catch(() => []);
  ctx.deadSet = new Set(keys);
  ctx.deadFetchedAt = now;
  return ctx.deadSet;
}

/**
 * Safely auto-update `targetPath` from `remote` ({ version, url, sha256 }).
 * Security guarantees:
 *   - HTTPS URL only
 *   - Exact SHA-256 verification (fail-closed)
 *   - `node --check <file>.new` syntax verification before replace
 *   - Atomic rename (.new -> target). No .bak created yet (per owner instruction).
 */
export async function applyAutoUpdate(remote, targetPath = fileURLToPath(import.meta.url), opts = {}) {
  const fetchFn = opts.fetchFn || fetch;
  const runCheckFn = opts.runCheckFn || ((p) => execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' }));
  const url = String(remote?.url || '').trim();
  const expectedSha = String(remote?.sha256 || '').trim().toLowerCase();
  if (!/^https:\/\//i.test(url)) return { updated: false, reason: 'invalid_url' };
  if (!/^[0-9a-f]{64}$/.test(expectedSha)) return { updated: false, reason: 'invalid_sha256' };

  const tmpPath = targetPath.replace(/\.mjs$/i, '.new.mjs');
  const safeTmpPath = tmpPath === targetPath ? `${targetPath}.new.mjs` : tmpPath;
  try {
    const res = await fetchFn(url, { method: 'GET', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return { updated: false, reason: `http_${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    if (actualSha !== expectedSha) return { updated: false, reason: 'sha256_mismatch' };
    fs.writeFileSync(safeTmpPath, buf);
    runCheckFn(safeTmpPath);
    fs.renameSync(safeTmpPath, targetPath);
    return { updated: true, version: String(remote?.version || ''), sha256: actualSha };
  } catch (err) {
    try { if (fs.existsSync(safeTmpPath)) fs.unlinkSync(safeTmpPath); } catch { /* ignore cleanup error */ }
    return { updated: false, reason: String(err?.message || err).slice(0, 120) };
  }
}

export function isInRollout(workerId, rolloutPct = 100) {
  const pct = Number(rolloutPct);
  if (!Number.isFinite(pct) || pct >= 100) return true;
  if (pct <= 0) return false;
  const h = crypto.createHash('sha256').update(String(workerId || '')).digest()[0];
  return (h / 256) * 100 < pct;
}

export function startHealthServer(port, state, workerId) {
  const p = Number(port) || 0;
  if (!(p > 0)) return null;
  const startedAt = Date.now();
  const srv = http.createServer((req, res) => {
    if ((req.url || '/').split('?')[0] === '/health') {
      const mem = process.memoryUsage();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        workerId,
        version: WORKER_VERSION,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        rssMb: Math.round(mem.rss / 1_048_576),
        heapMb: Math.round(mem.heapUsed / 1_048_576),
        collected: Number(state.collectedCount) || 0,
        captchas: Number(state.captchaCount) || 0,
        idleStreak: Number(state.idleStreak) || 0,
        backoffUntil: Number(state.backoffUntil) > Date.now() ? new Date(state.backoffUntil).toISOString() : null,
        lastError: String(state.lastError || '').slice(0, 120),
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  srv.listen(p, '0.0.0.0');
  return srv;
}

/**
 * Run one P1 -> P2 -> P3 cycle. Safe for tests: pass deps to stub fetchAmazon/postProduct/etc.
 */
export async function runCycle(ctx) {
  const { cfg, workerId, paths, state, log } = ctx;
  if (!ctx.dryRun) await refreshDeadAsinCache(ctx);
  let laneUsed = 'p1_urgent';
  const every = pageEveryMs(cfg, state);
  const take = every > 0 ? Math.max(PAGES_A_ROUND, cfg.batchSize) : cfg.batchSize;
  // With work in hand it asks for people's requests every two minutes, not before every few pages: the free Edge has
  // 100,000 requests a day for all workers together. When requests did come, it asks again at once.
  const ask = !(ctx.p2Cache?.length > 0) || Date.now() - Number(ctx.lastAskedAt || 0) >= ASK_EVERY_MS;
  const claimed = ask ? await ctx.claimJobs(cfg.edgeBase, workerId, cfg.workerSecret, cfg.batchSize) : { ok: true, jobs: [] };
  if (ask) ctx.lastAskedAt = claimed.jobs?.length > 0 ? 0 : Date.now();
  let jobs = claimed.ok ? claimed.jobs : [];
  if (!claimed.ok) log(`CLAIM_FAIL status=${claimed.status}`);

  // P2 fallback: when P1 is empty, prefetch up to 200 US candidates (price >= $3) via worker_v2 HMAC and drain locally.
  if (jobs.length === 0 && !ctx.dryRun && ctx.cfg.enableP2 !== false) {
    if (Array.isArray(ctx.p2Cache) && ctx.p2Cache.length > 0) {
      const fresh = ctx.p2Cache.filter((j) => !ctx.deadSet?.has(j.key) && !isAlreadyFetched(j.asin, state, { force: j.force === true }));
      jobs = fresh.slice(0, take);
      ctx.p2Cache = fresh.slice(take);
      if (jobs.length > 0) laneUsed = 'p2_render_v2';
    }
    if (jobs.length === 0) {
      let rawP2 = [];
      if (ctx.fetchWorkerV2Candidates) {
        rawP2 = await ctx.fetchWorkerV2Candidates(cfg.edgeBase, workerId, cfg.workerSecret, 200).catch(() => []);
      } else if (ctx.cfg.readToken && ctx.fetchRenderV2Candidates) {
        rawP2 = await ctx.fetchRenderV2Candidates(cfg.edgeBase, ctx.cfg.readToken, 40).catch(() => []);
      } else if (ctx.cfg.workerSecret) {
        rawP2 = await fetchWorkerV2Candidates(cfg.edgeBase, workerId, cfg.workerSecret, 200).catch(() => []);
      } else if (ctx.cfg.readToken) {
        rawP2 = await fetchRenderV2Candidates(cfg.edgeBase, ctx.cfg.readToken, 40).catch(() => []);
      }
      const fresh = rawP2.filter((j) => !ctx.deadSet?.has(j.key) && !isAlreadyFetched(j.asin, state, { force: j.force === true }));
      jobs = fresh.slice(0, take);
      if (Array.isArray(ctx.p2Cache)) ctx.p2Cache = fresh.slice(take);
      if (jobs.length > 0) laneUsed = 'p2_render_v2';
    }
  }

  // P3 fallback: when P1 & P2 are empty, re-scan ASINs older than 6 months (180d) with unchanged delta skip.
  if (jobs.length === 0 && !ctx.dryRun && ctx.cfg.enableP3 !== false) {
    jobs = pickStaleAsins(state, take).filter((j) => !ctx.deadSet?.has(j.key));
    if (jobs.length > 0) laneUsed = 'p3_stale_6m';
  }

  state.lastClaim = Date.now();
  if (jobs.length === 0) {
    state.idleStreak = Number(state.idleStreak || 0) + 1;
    return { claimed: 0, lane: 'idle', processed: [] };
  }
  state.idleStreak = 0;

  ctx.claimedThisRun = new Set();
  const processed = [];
  const deadToReport = [];
  const completedP1Keys = [];
  for await (const [job, read] of every > 0 ? sideBySide(jobs, ctx, every) : oneByOne(jobs, ctx)) {
    // Yield between jobs so /health stays responsive (<50ms) on 512MB single-core containers.
    await new Promise((r) => setImmediate(r));
    const asin = String(job.asin || '').toUpperCase();
    const isP1 = !job.lane || job.lane === 'p1_urgent' || job.lane === 'detail';
    let out = read;
    if (out.reason === 'no_product_title') {
      state.emptyStreak = Number(state.emptyStreak || 0) + 1;
      if (state.emptyStreak >= (state.captchaStreak ? 2 : EMPTY_PAGES_MAX)) out = { status: 'captcha', reason: 'no_product' };
    } else if (out.parsed || out.reason === 'not_found') state.emptyStreak = 0;
    processed.push({ asin, status: out.status, reason: out.reason || '' });
    if (out.status === 'ok') {
      const nextHash = productFingerprint(out.parsed);
      const prevHash = String(state?.fetched?.[asin]?.hash || '');
      // Unchanged delta skip (P3): skip redundant Edge POST & R2 put when core fields did not change.
      if (job.lane === 'p3_stale_6m' && prevHash && nextHash && prevHash === nextHash) {
        markFetched(asin, state, 'ok', job.attempts, nextHash);
        log(`DELTA_SKIP lane=${laneUsed} asin=${asin} unchanged=true`);
        continue;
      }
      let ingestOk = true;
      let ingestStatus = 200;
      if (ctx.dryRun) {
        log(`DRY_OK asin=${asin} fields=${Object.keys(out.parsed).length} images=${out.parsed.images?.length || 0}`);
      } else if (ctx.batchMode) {
        // Crash-safe local spool: flushes in 1 gzipped batch POST when threshold or timer hits (zero data loss).
        enqueuePending(paths.pending, { ...out.ingestBody, sourceChannel: 'worker_v2' }, 0);
        log(`BUFFERED lane=${laneUsed} asin=${asin} fields=${Object.keys(out.parsed).length} images=${out.parsed.images?.length || 0}`);
      } else {
        try {
          const r = await ctx.postProduct(cfg.edgeBase, out.ingestBody, workerId, cfg.workerSecret);
          ingestOk = r.ok;
          ingestStatus = r.status;
          if (!r.ok) enqueuePending(paths.pending, { ...out.ingestBody, sourceChannel: 'worker_v2' }, r.status);
        } catch {
          ingestOk = false;
          ingestStatus = 0;
          enqueuePending(paths.pending, { ...out.ingestBody, sourceChannel: 'worker_v2' }, 0);
        }
      }
      if (ingestOk) {
        markFetched(asin, state, 'ok', job.attempts, nextHash);
        state.collectedCount = Number(state.collectedCount || 0) + 1;
        state.captchaStreak = 0;
        if (!ctx.dryRun && isP1) completedP1Keys.push(job.key || `${MARKET}:${asin}`);
        if (!ctx.batchMode) {
          log(`OK lane=${laneUsed} asin=${asin} fields=${Object.keys(out.parsed).length} images=${out.parsed.images?.length || 0} status=${out.parsed.stockStatus || '-'} price=${out.parsed.price || 0}`);
        }
      } else {
        log(`INGEST_FAIL lane=${laneUsed} asin=${asin} status=${ingestStatus}`);
      }
      continue;
    }
    if (out.status === 'skipped') {
      if (!ctx.dryRun && isP1) completedP1Keys.push(job.key || `${MARKET}:${asin}`);
      continue;
    }
    if (out.status === 'captcha') {
      state.captchaCount = Number(state.captchaCount || 0) + 1;
      state.captchaStreak = Number(state.captchaStreak || 0) + 1;
      const cooldownMs = nextCaptchaCooldownMs(state.captchaStreak);
      state.backoffUntil = Date.now() + cooldownMs;
      state.lastError = `captcha:${asin}`;
      state.emptyStreak = 0;
      log(`CAPTCHA lane=${laneUsed} asin=${asin} reason=${out.reason || ''} streak=${state.captchaStreak} backoffMs=${cooldownMs}`);
      break;
    }
    if (out.status === 'failed_final') {
      const reasonStr = String(out.reason || '');
      if (reasonStr.includes('halal_blocked')) {
        markFetched(asin, state, 'blocked:halal_blocked', job.attempts);
      } else {
        if (reasonStr === 'not_found' && (Number(job.attempts) || 1) >= 2) {
          deadToReport.push(`${MARKET}:${asin}`);
        }
        if (job.attempts >= (Number(cfg.maxAttempts) || 3)) markFetched(asin, state, `failed:${reasonStr}`, job.attempts);
      }
      if (!ctx.dryRun && isP1) completedP1Keys.push(job.key || `${MARKET}:${asin}`);
      log(`FAIL_FINAL lane=${laneUsed} asin=${asin} reason=${reasonStr}`);
      continue;
    }
    log(`RETRY lane=${laneUsed} asin=${asin} reason=${out.reason} attempts=${job.attempts}`);
  }
  if (completedP1Keys.length > 0 && !ctx.dryRun) {
    await ctx.completeJob(cfg.edgeBase, { keys: [...new Set(completedP1Keys)] }, workerId, cfg.workerSecret).catch(() => {});
  }
  if (deadToReport.length > 0 && !ctx.dryRun) {
    const repFn = ctx.reportDeadAsins || reportDeadAsins;
    await repFn(cfg.edgeBase, deadToReport, workerId, cfg.workerSecret).catch(() => {});
    if (ctx.deadSet) for (const k of deadToReport) ctx.deadSet.add(k);
    log(`DEAD_REPORTED count=${deadToReport.length}`);
  }
  return { claimed: jobs.length, every, lane: laneUsed, processed, deadReported: deadToReport.length };
}

function parseCliArgs(argv) {
  const args = { dry: false, once: false, asins: [], asinsFile: '' };
  for (const a of argv) {
    if (a === '--dry') args.dry = true;
    else if (a === '--once') args.once = true;
    else if (a.startsWith('--asins=')) args.asins = a.slice(8).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    else if (a.startsWith('--asins-file=')) args.asinsFile = a.slice(13);
  }
  return args;
}

export function readAsinsFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (raw.startsWith('[')) {
      const arr = JSON.parse(raw);
      return arr.map((x) => String(typeof x === 'string' ? x : x?.asin || '').trim().toUpperCase()).filter((a) => ASIN_RE.test(a));
    }
    return raw.split(/[\s,]+/).map((s) => s.trim().toUpperCase()).filter((a) => ASIN_RE.test(a));
  } catch {
    return [];
  }
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  const paths = workerPaths(defaultDataDir());
  const cfg = loadConfig(paths);
  const dryRun = cli.dry || cfg.dryRun;
  const log = (line) => appendLog(paths, line);

  // Self-provisioning auto-register when no WORKER_SECRET is present (never runs during --dry).
  if (!dryRun && !cfg.workerSecret) {
    const reg = await registerWorker(cfg.edgeBase, os.hostname(), process.platform);
    if (!reg.ok) {
      console.error(`Auto-register failed (${reg.status}): ${reg.error}`);
      process.exitCode = 1;
      return;
    }
    cfg.workerName = reg.workerId;
    cfg.workerSecret = reg.secret;
    fs.mkdirSync(paths.dataDir, { recursive: true });
    fs.writeFileSync(paths.config, JSON.stringify({
      workerName: cfg.workerName,
      workerSecret: cfg.workerSecret,
      edgeBase: cfg.edgeBase,
      batchSize: cfg.batchSize,
      fetchDelayMs: cfg.fetchDelayMs,
      pollMs: cfg.pollMs,
      maxAttempts: cfg.maxAttempts,
      versionCheckEveryMs: cfg.versionCheckEveryMs,
      dryRun: false,
    }, null, 2), { mode: 0o600 });
    log(`AUTO_REGISTERED workerId=${cfg.workerName} status=${reg.status}`);
  }

  const workerId = /^wv2-/i.test(cfg.workerName) ? cfg.workerName : `wv2-${cfg.workerName.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 20)}`;

  // DRY-RUN: live amazon.com fetch for explicit ASINs, NO edge POSTs, JSON lines to stdout.
  if (dryRun) {
    const asins = cli.asins.length > 0 ? cli.asins : (cli.asinsFile ? readAsinsFile(cli.asinsFile) : []);
    if (asins.length === 0) {
      console.error('Dry run needs --asins=B0...,B0... or --asins-file=<path>');
      process.exit(2);
    }
    const state = loadLocalState(paths.state);
    const netState = { cookies: {}, uaIndex: 0 };
    const ctx = {
      cfg, workerId, paths, state, netState, dryRun: true, log: () => {},
      fetchAmazon, claimJobs: async () => ({ ok: true, jobs: asins.map((a) => ({ asin: a, market: MARKET, attempts: 1 })) }),
      postProduct: async () => ({ ok: true, status: 200 }), completeJob: async () => ({ ok: true }),
    };
    const ctxJobs = { ...ctx, claimedThisRun: new Set() };
    let okCount = 0;
    for (const asin of asins) {
      const out = await processJob({ asin, market: MARKET, attempts: 1 }, ctxJobs);
      if (out.status === 'ok') okCount += 1;
      process.stdout.write(`${JSON.stringify({ asin, status: out.status, reason: out.reason || '', product: out.parsed || null })}\n`);
      if (cfg.fetchDelayMs > 0) await sleep(cfg.fetchDelayMs);
    }
    log(`DRY_RUN done total=${asins.length} ok=${okCount}`);
    process.exitCode = okCount === asins.length ? 0 : 1;
    return;
  }

  const lock = acquireLock(paths.lock);
  if (!lock.ok) {
    console.error(`worker-v2 already running (pid=${lock.pid})`);
    process.exitCode = 1;
    return;
  }
  const state = loadLocalState(paths.state);
  if (!state.runId) state.runId = crypto.randomUUID();
  const ctx = {
    cfg, workerId, paths, state, dryRun: false, log,
    batchMode: true,
    p2Cache: [],
    lastBatchFlushAt: Date.now(),
    netState: state.net || (state.net = { cookies: {}, uaIndex: 0 }),
    fetchAmazon, claimJobs, completeJob, postProduct, postProductBatch, reportHeartbeat,
  };
  let running = true;
  const stop = () => { running = false; ctx.stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  log(`BOOT workerId=${workerId} edge=${cfg.edgeBase} version=${WORKER_VERSION} dryRun=${dryRun}`);
  const healthSrv = startHealthServer(process.env.PORT, state, workerId);
  // Stagger start across 50-100+ machines to avoid simultaneous spikes.
  if (!cli.once && process.env.DISABLE_START_JITTER !== '1') {
    const jitterMs = Math.floor(Math.random() * 15_000);
    if (jitterMs > 0) await sleep(jitterMs);
  }
  let lastVersionCheck = 0;
  let lastCtrlCheck = 0;
  try {
    while (running) {
      if (Date.now() - lastCtrlCheck >= ASK_EVERY_MS) {
        lastCtrlCheck = Date.now();
        const ctrl = await fetchWorkerV2Controls(cfg.edgeBase, workerId, cfg.workerSecret).catch(() => null);
        if (ctrl) {
          if (ctrl.disabled) { log('ADMIN_DISABLED'); break; }
          state.pausedUntil = Date.parse(ctrl.pauseUntil || '') || 0; // apart from a block, so that Resume works at once
          if (Number(ctrl.batchSize) > 0) cfg.batchSize = Math.max(1, Math.min(8, Number(ctrl.batchSize)));
          if (Number(ctrl.throttleMs) >= 1000) cfg.fetchDelayMs = Number(ctrl.throttleMs);
          if (typeof ctrl.enableP2 === 'boolean') cfg.enableP2 = ctrl.enableP2;
          if (typeof ctrl.enableP3 === 'boolean') cfg.enableP3 = ctrl.enableP3;
        }
      }
      if (Date.now() - lastVersionCheck >= cfg.versionCheckEveryMs) {
        lastVersionCheck = Date.now();
        const v = await checkVersion(ctx);
        if (v.updateAvailable) {
          const pct = Number(v.remote?.rolloutPct ?? 100);
          if (!isInRollout(workerId, pct)) {
            log(`UPDATE_DEFERRED version=${v.remote.version} rolloutPct=${pct}`);
          } else {
            log(`UPDATE_AVAILABLE local=${v.localSha} remote=${v.remote.sha256} version=${v.remote.version}`);
            if (process.env.AUTO_UPDATE !== '0' && !process.env.RENDER) {
              const up = await applyAutoUpdate(v.remote);
              if (up.updated) {
                log(`AUTO_UPDATED version=${up.version} sha256=${up.sha256}`);
                saveLocalState(paths.state, state);
                releaseLock(paths.lock);
                if (healthSrv) healthSrv.close();
                if (!process.env.RENDER) {
                  spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: 'inherit' }).unref();
                }
                return;
              }
              log(`AUTO_UPDATE_SKIPPED reason=${up.reason}`);
            }
          }
        }
      }
      const waitUntil = Math.max(Number(state.backoffUntil || 0), Number(state.pausedUntil || 0));
      if (waitUntil > Date.now()) {
        log(`BACKOFF until=${new Date(waitUntil).toISOString()}`);
        await sleep(Math.min(cfg.pollMs, waitUntil - Date.now()));
        continue;
      }
      try {
        const res = await runCycle(ctx);
        const rests = Number(state.backoffUntil || 0) > Date.now(); // a rest can take hours: send what is ready first
        const timerDue = rests || Date.now() - Number(ctx.lastBatchFlushAt || 0) >= cfg.batchFlushMs;
        const fr = await flushPendingBatch(
          paths.pending,
          (items, wid) => postProductBatch(cfg.edgeBase, items, wid || workerId, cfg.workerSecret),
          { minBatch: cfg.batchUploadSize, maxBatch: 200, force: timerDue || cli.once }
        ).catch(() => ({ sent: 0, skipped: true }));
        if (!fr.skipped && fr.sent > 0) {
          ctx.lastBatchFlushAt = Date.now();
          log(`BATCH_SENT count=${fr.sent} remaining=${fr.remaining || 0}`);
        }
        if (res.claimed === 0) await sleep(nextIdlePollMs(state.idleStreak, cfg.pollMs));
        else if (!res.every) await sleep(pageGapMs(cfg, res.claimed)); // side by side, the next round keeps the time itself
      } catch (err) {
        state.lastError = String(err?.message || err).slice(0, 160);
        log(`CYCLE_ERR ${state.lastError}`);
        await sleep(cfg.pollMs);
      }
      const now = Date.now();
      const rests = Number(state.backoffUntil || 0) > now;
      if (rests || now - Number(state.lastHeartbeatAt || 0) >= 300_000) {
        state.lastHeartbeatAt = now;
        await reportHeartbeat(cfg.edgeBase, {
          status: rests ? 'resting' : 'running',
          ...(rests ? { restUntil: new Date(state.backoffUntil).toISOString() } : {}),
          runId: state.runId,
          collected: Number(state.collectedCount) || 0,
          captchas: Number(state.captchaCount) || 0,
          lastError: String(state.lastError || '').slice(0, 160),
        }, workerId, cfg.workerSecret).catch(() => {});
      }
      saveLocalState(paths.state, state);
      if (cli.once) break;
    }
  } finally {
    await flushPendingBatch(
      paths.pending,
      (items, wid) => postProductBatch(cfg.edgeBase, items, wid || workerId, cfg.workerSecret),
      { minBatch: 1, maxBatch: 200, force: true }
    ).catch(() => {});
    if (healthSrv) healthSrv.close();
    saveLocalState(paths.state, state);
    releaseLock(paths.lock);
    log('STOP');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

export { AMAZON_HOST, MARKET, isHalalBlocked };
