// Worker V2 — amazon.com fetcher (US-pinned).
// Cookie jar for session-id / i18n-prefs / skin-original, 3 Chrome/Windows UA rotation, 14s timeout.
// Location bootstrap: amazon.com geolocates this machine to a non-US country (e.g. Bangladesh),
// which hides buybox price / stock / BSR. We set the US delivery ZIP (10001, New York NY) through
// the GLOW address-change endpoint (form-encoded) once per session, then reuse the cookies.
import { AMAZON_HOST, CAPTCHA_RE } from './parser.js';

export const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
];

const COOKIE_KEEP = /^(session-id|session-id-time|session-token|ubid-main|i18n-prefs|skin-original|lc-main|sp-cdn|bm_sv)$/i;
const FETCH_TIMEOUT_MS = 14_000;
const MAX_HTML_BYTES = 4_000_000;
const GLOW_RETRY_COOLDOWN_MS = 10 * 60_000;
export const US_ZIP = '10001';
export const US_LOCATION = { zipCode: '10001', state: 'NY' };

export function productUrl(asin) {
  return `https://${AMAZON_HOST}/dp/${String(asin || '').trim().toUpperCase()}`;
}

/** Hard US pin: reject any URL that is not on www.amazon.com. */
export function assertUsUrl(url) {
  const u = new URL(url);
  if (u.hostname !== AMAZON_HOST) throw new Error(`Worker V2 is US-only (got ${u.hostname})`);
  return u;
}

export function pickUserAgent(state) {
  const idx = Math.abs(Number(state?.uaIndex) || 0) % USER_AGENTS.length;
  return USER_AGENTS[idx];
}

export function storeCookies(jar, host, res) {
  const rawList = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  for (const item of rawList) {
    const pair = String(item || '').split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (!COOKIE_KEEP.test(name)) continue;
    if (val && val !== '-' && val !== '""') jar[name] = val;
  }
}

export function cookieHeader(jar) {
  if (!jar || typeof jar !== 'object') return '';
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function browserHeaders(state, referer = '') {
  const h = {
    'User-Agent': pickUserAgent(state),
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
    'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'same-origin',
    'Upgrade-Insecure-Requests': '1',
  };
  if (referer) h['Referer'] = referer;
  const ck = cookieHeader(state.cookies);
  if (ck) h['Cookie'] = ck;
  return h;
}

async function rawFetch(url, options, ms = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function readTextCapped(res, maxBytes = MAX_HTML_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const t = await res.text();
    return t.length > maxBytes ? t.slice(0, maxBytes) : t;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        chunks.push(Buffer.from(value));
        if (total >= maxBytes) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, Math.min(total, maxBytes)).toString('utf8');
}

export function extractGlowToken(html) {
  const s = String(html || '');
  return /anti-csrftoken-a2z&quot;:&quot;([^&]+)&quot;/.exec(s)?.[1]
    || /id="glowValidationToken"[^>]*value="([^"]+)"/.exec(s)?.[1]
    || '';
}

/**
 * Set the delivery location to a US ZIP via GLOW address-change (form-encoded).
 * Returns { ok, location?, error? }. Mutates state.cookies and sets state.usLocationSet.
 */
export async function ensureUsLocation(state = {}, probeUrl = '') {
  if (state.usLocationSet) return { ok: true, location: state.usLocation || US_LOCATION };
  if (Number(state.glowBackoffUntil || 0) > Date.now()) {
    return { ok: false, error: 'glow_cooldown' };
  }
  if (!state.cookies) state.cookies = {};
  try {
    // The GLOW csrf token only renders on a product page (the homepage returns a stub).
    const referer = probeUrl ? assertUsUrl(probeUrl).toString() : `https://${AMAZON_HOST}/`;
    const page = await rawFetch(referer, { method: 'GET', headers: browserHeaders(state, referer), redirect: 'follow' });
    storeCookies(state.cookies, AMAZON_HOST, page);
    const html = await readTextCapped(page);
    if (CAPTCHA_RE.test(html)) {
      state.glowBackoffUntil = Date.now() + GLOW_RETRY_COOLDOWN_MS;
      return { ok: false, error: 'captcha_on_probe' };
    }
    const token = extractGlowToken(html);
    if (!token) {
      state.glowBackoffUntil = Date.now() + GLOW_RETRY_COOLDOWN_MS;
      return { ok: false, error: 'no_glow_token' };
    }
    const form = new URLSearchParams({
      locationType: 'LOCATION_INPUT',
      zipCode: US_ZIP,
      deviceType: 'web',
      storeContext: 'generic',
      pageType: 'Detail',
      actionSource: 'glow',
    }).toString();
    const res = await rawFetch(`https://${AMAZON_HOST}/portal-migration/hz/glow/address-change?actionSource=glow`, {
      method: 'POST',
      headers: {
        'User-Agent': pickUserAgent(state),
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'anti-csrftoken-a2z': token,
        'Origin': `https://${AMAZON_HOST}`,
        'Referer': referer,
        'Cookie': cookieHeader(state.cookies),
      },
      body: form,
    });
    storeCookies(state.cookies, AMAZON_HOST, res);
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    if (res.ok && json && Number(json.isAddressUpdated) === 1) {
      state.usLocationSet = true;
      state.usLocation = {
        zipCode: String(json?.address?.zipCode || US_ZIP),
        state: String(json?.address?.state || US_LOCATION.state),
        countryCode: String(json?.address?.countryCode || 'US'),
      };
      return { ok: true, location: state.usLocation };
    }
    return { ok: false, error: `address_change_http_${res.status}` };
  } catch (err) {
    state.glowBackoffUntil = Date.now() + GLOW_RETRY_COOLDOWN_MS;
    return { ok: false, error: String(err?.message || err) };
  }
}

/**
 * Fetch a US product page. Returns { blocked, status, html, finalUrl }.
 * `blocked` is true for captcha / 429 / 503. `state` carries { cookies, uaIndex, usLocationSet }.
 */
export async function fetchAmazon(url, state = {}, nowMs = Date.now()) {
  const target = assertUsUrl(url).toString();
  if (!state.cookies) state.cookies = {};
  if (!state.usLocationSet) await ensureUsLocation(state, target);
  try {
    const res = await rawFetch(target, {
      headers: browserHeaders(state, `https://${AMAZON_HOST}/`),
      redirect: 'follow',
    });
    storeCookies(state.cookies, AMAZON_HOST, res);
    const finalUrl = res.url || target;
    if (res.status === 429 || res.status === 503) {
      return { blocked: true, status: res.status, html: '', finalUrl };
    }
    if (!res.ok) return { blocked: false, status: res.status, html: '', finalUrl };
    const html = await readTextCapped(res);
    if (!html || CAPTCHA_RE.test(html)) {
      return { blocked: true, status: 'captcha', html: '', finalUrl };
    }
    return { blocked: false, status: res.status, html, finalUrl };
  } catch (err) {
    return { blocked: false, status: err?.name || 'err', html: '', finalUrl: target, error: String(err?.message || err) };
  }
}
