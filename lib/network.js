// Worker V2 — reads the product pages of one shop: the US, or another country of MARKETS.
// Cookie jar for session-id / i18n-prefs / skin-original, one fixed browser identity, 14s timeout.
// Location: the shop sees from where this machine asks (e.g. Bangladesh) and then hides price, stock
// and rank. It is told a place in its own country, whatever country the machine is in, through
// the GLOW address-change endpoint (form-encoded) once per session, then reuse the cookies.
import { AMAZON_HOST, CAPTCHA_RE } from './parser.js';

/** One identity, always the same. A worker does not change its face to get past a block: it stops and slows down. */
export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const COOKIE_KEEP = /^(session-id|session-id-time|session-token|ubid-[a-z]+|i18n-prefs|skin-original|lc-[a-z]+|sp-cdn|bm_sv)$/i;
const FETCH_TIMEOUT_MS = 14_000;
const MAX_HTML_BYTES = 4_000_000;
const GLOW_RETRY_COOLDOWN_MS = 10 * 60_000;
export const US_ZIP = '10001';
export const US_LOCATION = { zipCode: '10001', state: 'NY' };
/** Price, stock and delivery differ by region. Twelve large cities; the admin can give a worker its own list. */
export const US_ZIPS = ['10001', '90001', '60601', '77001', '33101', '75201', '98101', '30301', '85001', '19102', '80202', '02108'];
/** The countries this worker can read. The same places as in the list of the Edge. */
export const MARKETS = {
  US: { host: AMAZON_HOST, language: 'en-US,en;q=0.9', form: /^\d{5}$/, places: US_ZIPS },
  UK: { host: 'www.amazon.co.uk', language: 'en-GB,en;q=0.9', form: /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/, places: ['SW1A 1AA', 'M1 1AE', 'B1 1BB', 'LS1 4DY', 'G2 1DU', 'BS1 4DJ'] },
};
export const marketFor = (raw) => { const m = String(raw || '').trim().toUpperCase(); return Object.hasOwn(MARKETS, m) ? m : 'US'; };
const shopOf = (state) => MARKETS[marketFor(state?.market)];
const DAY_MS = 86_400_000;

/** One postcode for the whole day, the next one tomorrow. Two workers begin at different places of the list. */
export function zipOfDay(workerId = '', pool = null, nowMs = Date.now(), market = 'US') {
  const shop = MARKETS[marketFor(market)];
  const own = (Array.isArray(pool) ? pool : []).map((z) => String(z || '').trim().toUpperCase()).filter((z) => shop.form.test(z));
  const list = own.length > 0 ? own : shop.places;
  let h = 0;
  for (const c of String(workerId)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return list[(h + Math.floor(nowMs / DAY_MS)) % list.length];
}

/** Takes the postcode of today; the shop is told before the next page. True when it changed. */
export function useZip(state, zip) {
  if (!zip || state.zip === zip) return false;
  state.zip = zip;
  state.usLocationSet = false;
  state.usLocation = null;
  state.glowBackoffUntil = 0;
  return true;
}

/** Another country is another shop: nothing of the old one may be sent to it. True when it changed. */
export function useMarket(state, market) {
  const m = marketFor(market);
  if (marketFor(state.market) === m) { state.market = m; return false; }
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, { market: m, cookies: {} });
  return true;
}

export function productUrl(asin, market = 'US') {
  return `https://${MARKETS[marketFor(market)].host}/dp/${String(asin || '').trim().toUpperCase()}`;
}

/** Only the shop of its country is ever opened. */
export function assertShopUrl(url, market = 'US') {
  const u = new URL(url);
  if (u.hostname !== MARKETS[marketFor(market)].host) throw new Error(`This worker reads ${MARKETS[marketFor(market)].host} only (got ${u.hostname})`);
  return u;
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
    'User-Agent': USER_AGENT,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': shopOf(state).language,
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
 * Set the delivery location through GLOW address-change (form-encoded).
 * Returns { ok, location?, error? }. Mutates state.cookies and sets state.usLocationSet.
 */
export async function ensureUsLocation(state = {}, probeUrl = '') {
  if (state.usLocationSet) return { ok: true, location: state.usLocation || US_LOCATION };
  if (Number(state.glowBackoffUntil || 0) > Date.now()) {
    return { ok: false, error: 'glow_cooldown' };
  }
  if (!state.cookies) state.cookies = {};
  const { host } = shopOf(state);
  const place = state.zip || shopOf(state).places[0];
  try {
    // The GLOW csrf token only renders on a product page (the homepage returns a stub).
    const referer = probeUrl ? assertShopUrl(probeUrl, state.market).toString() : `https://${host}/`;
    const page = await rawFetch(referer, { method: 'GET', headers: browserHeaders(state, referer), redirect: 'follow' });
    storeCookies(state.cookies, host, page);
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
      zipCode: place,
      deviceType: 'web',
      storeContext: 'generic',
      pageType: 'Detail',
      actionSource: 'glow',
    }).toString();
    const res = await rawFetch(`https://${host}/portal-migration/hz/glow/address-change?actionSource=glow`, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': '*/*',
        'Accept-Language': shopOf(state).language,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'anti-csrftoken-a2z': token,
        'Origin': `https://${host}`,
        'Referer': referer,
        'Cookie': cookieHeader(state.cookies),
      },
      body: form,
    });
    storeCookies(state.cookies, host, res);
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    if (res.ok && json && Number(json.isAddressUpdated) === 1) {
      state.usLocationSet = true;
      state.usLocation = {
        zipCode: String(json?.address?.zipCode || place),
        state: String(json?.address?.state || ''),
        countryCode: String(json?.address?.countryCode || (marketFor(state.market) === 'UK' ? 'GB' : 'US')),
      };
      return { ok: true, location: state.usLocation };
    }
    return { ok: false, error: `address_change_http_${res.status}` };
  } catch (err) {
    state.glowBackoffUntil = Date.now() + GLOW_RETRY_COOLDOWN_MS;
    return { ok: false, error: String(err?.message || err) };
  }
}

let locating = null; // pages read side by side share one address change

/**
 * Fetch a product page of the worker's country. Returns { blocked, status, html, finalUrl }.
 * `blocked` is true for captcha / 429 / 503. `state` carries { cookies, usLocationSet }.
 */
export async function fetchAmazon(url, state = {}, nowMs = Date.now()) {
  const target = assertShopUrl(url, state.market).toString();
  const { host } = shopOf(state);
  if (!state.cookies) state.cookies = {};
  if (!state.usLocationSet) await (locating ||= ensureUsLocation(state, target).finally(() => { locating = null; }));
  try {
    const res = await rawFetch(target, {
      headers: browserHeaders(state, `https://${host}/`),
      redirect: 'follow',
    });
    storeCookies(state.cookies, host, res);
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
