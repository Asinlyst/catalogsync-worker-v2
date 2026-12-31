// Worker V2 — US full-detail product parser.
// Ported from Render Collector v2 (parsePage + helpers) with ASCII/US-only regexes
// so the patterns survive the source's legacy mojibake safely.

export const ASIN_RE = /^[A-Z0-9]{10}$/;
export const ISBN10_RE = /^[0-9]{9}[0-9X]$/;
export const AMAZON_HOST = 'www.amazon.com';
export const IMAGE_MAX = 30;

// Invisible bidi marks (`&lrm;`, `&rlm;`, numeric entities) sit in front of tech-spec values
// on current US pages and break the value-after-`>` regexes; replace them with a space.
const BIDI_MARK_RE = /&(?:lrm|rlm|zwj|zwnj|bom);|&#(?:8206|8207|8204|8205|65279);/gi;
export const stripBidiMarks = (s) => String(s || '').replace(BIDI_MARK_RE, ' ');

export const stripHtml = (s) => String(s || '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&')
  .replace(/&#39;/g, "'")
  .replace(/&quot;/g, '"')
  .replace(/&#x27;/g, "'")
  .replace(/&nbsp;/g, ' ')
  .replace(BIDI_MARK_RE, ' ')
  .replace(/\s+/g, ' ')
  .trim();

export const parseNum = (s) => {
  const m = String(s || '').replace(/[^\d.,]/g, '').match(/(\d[\d,]*)(?:\.(\d{1,2}))?/);
  return m ? (Number.parseFloat(`${m[1].replace(/,/g, '')}.${m[2] || '0'}`) || 0) : 0;
};

export function extractCanonicalAsin(url) {
  try {
    const u = new URL(url);
    const m = /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:[/?#]|$)/i.exec(u.pathname);
    return m ? m[1].toUpperCase() : '';
  } catch {
    return '';
  }
}

export function parseMainPrice(html) {
  const containers = [
    /id="corePriceDisplay_desktop_feature_div"[\s\S]{0,6000}/i.exec(html)?.[0],
    /id="corePrice_desktop"[\s\S]{0,5000}/i.exec(html)?.[0],
    /id="apex_desktop"[\s\S]{0,5000}/i.exec(html)?.[0],
    /id="desktop_buybox"[\s\S]{0,5000}/i.exec(html)?.[0],
    /id="olpLinkWidget_feature_div"[\s\S]{0,2500}/i.exec(html)?.[0],
  ].filter(Boolean);
  for (const box of containers) {
    const wf = /class="a-price-whole"[^>]*>\s*([\d,]+)[\s\S]{0,160}?class="a-price-fraction"[^>]*>\s*(\d{2})/i.exec(box);
    if (wf) {
      const val = Number.parseFloat(`${wf[1].replace(/,/g, '')}.${wf[2]}`);
      if (Number.isFinite(val) && val > 0 && val < 20000) return +val.toFixed(2);
    }
    const off = /class="a-price[^"]*"[\s\S]{0,200}?class="a-offscreen"[^>]*>\s*(?:\$|£|&pound;|&#163;)?\s*([\d,]+\.\d{2})\s*</i.exec(box);
    if (off) {
      const val = Number.parseFloat(off[1].replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0 && val < 20000) return +val.toFixed(2);
    }
  }
  const jm = /"priceAmount"\s*:\s*(\d+(?:\.\d{1,2})?)/i.exec(html);
  if (jm) {
    const val = Number.parseFloat(jm[1]);
    if (Number.isFinite(val) && val > 0 && val < 20000) return +val.toFixed(2);
  }
  return 0;
}

export function parseListPrice(html) {
  const core = /id="corePriceDisplay_desktop_feature_div"[\s\S]{0,6000}/i.exec(html)?.[0] || html;
  const m = /class="basisPrice"[\s\S]{0,300}?class="a-offscreen"[^>]*>\s*(?:\$|£|&pound;|&#163;)?\s*([\d,]+\.\d{2})\s*</i.exec(core)
    || /data-a-strike="true"[\s\S]{0,200}?class="a-offscreen"[^>]*>\s*(?:\$|£|&pound;|&#163;)?\s*([\d,]+\.\d{2})\s*</i.exec(core);
  if (!m) return 0;
  const val = Number.parseFloat(m[1].replace(/,/g, ''));
  return Number.isFinite(val) && val > 0 && val < 20000 ? +val.toFixed(2) : 0;
}

export function parseBuyBox(html) {
  const sellerIdM = /id="sellerProfileTriggerId"[^>]*href="[^"]*seller=([A-Z0-9]{10,16})/i.exec(html)
    || /"merchantId"\s*:\s*"([A-Z0-9]{10,16})"/i.exec(html);
  const sellerNameM = /id="sellerProfileTriggerId"[^>]*>([\s\S]{1,80}?)<\/a>/i.exec(html)
    || /offer-display-feature-name="desktop-merchant-info"[\s\S]{0,400}?<span[^>]*class="[^"]*offer-display-feature-text-message[^"]*"[^>]*>([\s\S]{1,80}?)<\/span>/i.exec(html)
    || /tabular-buybox-text[^>]*tabular-attribute-name="Sold by"[\s\S]{0,300}?<span[^>]*>([\s\S]{1,80}?)<\/span>/i.exec(html)
    || /offer-display-feature-name="desktop-merchant-info"[\s\S]{0,600}?<a[^>]*>([\s\S]{1,80}?)<\/a>/i.exec(html)
    || /Sold by[\s\S]{0,80}?<a[^>]*>([\s\S]{1,80}?)<\/a>/i.exec(html)
    || /id="merchant-info"[^>]*>([\s\S]{0,250}?)<\/div>/i.exec(html);
  let buyBoxSeller = stripHtml(sellerNameM?.[1] || '')
    .replace(/^(?:Dispatched from and )?sold by\s+/i, '')
    .replace(/\s*and Fulfilled by Amazon.*$/i, '')
    .replace(/\s*Ships from.*$/i, '')
    .trim()
    .slice(0, 80);
  if (!buyBoxSeller && /ships from and sold by amazon/i.test(html)) buyBoxSeller = 'Amazon';
  const buyBoxSellerId = sellerIdM ? sellerIdM[1].toUpperCase() : '';
  return { buyBoxSeller, buyBoxSellerId };
}

export function parseRatingBreakdown(html) {
  const out = {};
  const re = /(\d)\s+stars?\s+represent(?:s|ed)?\s+(\d{1,3})\s*%/gi;
  let m;
  while ((m = re.exec(html))) {
    const star = m[1];
    const pct = Math.min(100, Math.max(0, Number.parseInt(m[2], 10) || 0));
    if (star >= '1' && star <= '5' && out[star] === undefined) out[star] = pct;
  }
  if (Object.keys(out).length === 0) {
    const histBlock = (/id="histogramTable"[\s\S]{0,3500}?<\/table>/i.exec(html) || [])[0] || '';
    const rowRe = /(\d)\s+star[\s\S]{0,400}?(\d{1,3})\s*%/gi;
    while ((m = rowRe.exec(histBlock))) {
      const star = m[1];
      const pct = Math.min(100, Math.max(0, Number.parseInt(m[2], 10) || 0));
      if (star >= '1' && star <= '5' && out[star] === undefined) out[star] = pct;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function extractRanksFromText(text, bare = false) {
  const ranks = [];
  // The British shop writes "1,234 in Home & Kitchen (See Top 100 …) 12 in Mugs", without a sign before the number.
  const re = bare
    ? /(?:^|[\s:])([\d,]{1,12})\s+in\s+([A-Z][^(\n#]{1,69}?)(?=\s*(?:\(|$|[\d,]{1,12}\s+in\s|Date First|Customer Reviews|Manufacturer|ASIN))/g
    : /(?:#|Nr\.?\s*)([\d,.]+)\s+in\s+([^(\n#]{2,70}?)(?=\s*(?:\(|#|Nr\.|$))/gi;
  let m;
  while ((m = re.exec(text)) && ranks.length < 4) {
    const r = Number.parseInt(m[1].replace(/[^\d]/g, ''), 10) || 0;
    const c = m[2]
      .replace(/\s+ASIN\s+[A-Z0-9]{10}\b[\s\S]*$/i, '')
      .replace(/\s+Customer Reviews\b[\s\S]*$/i, '')
      .replace(/\s*\(See Top.*$/i, '')
      .replace(/&#34;|&quot;/g, '"')
      .replace(/\)+$/, '')
      .trim()
      .slice(0, 80);
    if (r > 0 && r < 50_000_000 && c && !ranks.some((x) => x.category === c)) {
      ranks.push({ rank: r, category: c });
    }
  }
  return ranks;
}

export function cleanBsrHtml(raw) {
  return stripHtml(
    String(raw || '')
      .replace(/&#0*35;|&num;/gi, '#')
      .replace(/&lrm;|&rlm;|&nbsp;/gi, ' ')
  );
}

export function parseSubBsr(html, market = 'US') {
  const labelRe = /Best Sellers Rank/gi;
  let m;
  let guard = 0;
  let ranks = [];
  while ((m = labelRe.exec(html)) && guard < 12) {
    guard += 1;
    const got = extractRanksFromText(cleanBsrHtml(html.slice(m.index, m.index + 7000)));
    if (got.length > 0) { ranks = got; break; }
  }
  if (ranks.length === 0 && market === 'UK') {
    const at = html.search(/Best Sellers Rank/i);
    if (at >= 0) ranks = extractRanksFromText(cleanBsrHtml(html.slice(at, at + 4000)), true);
  }
  if (ranks.length === 0) {
    const di = html.search(/Product information|Product details|prodDetails|detailBullets|productDetails/i);
    if (di >= 0) ranks = extractRanksFromText(cleanBsrHtml(html.slice(di, di + 60000)));
  }
  return {
    bsr: ranks[0]?.rank || 0,
    bsrCategory: ranks[0]?.category || '',
    subBsr: ranks[1]?.rank || 0,
    subCategory: ranks[1]?.category || '',
  };
}

/** What stands in the page's own box with this id. The rest of the page is full of other products and says nothing about this one. */
const boxOf = (html, id, chars = 3000) => { const at = html.search(new RegExp(`\\bid="(?:${id})"`, 'i')); return at < 0 ? '' : html.slice(at, at + chars); };
/** The value of a line under the Buy Box ("Ships from", "Returns"), never its label. */
const buyBoxLine = (html, id) => {
  const box = boxOf(html, id);
  const next = [...box.matchAll(/\bid="([a-z]+_feature_div)"/gi)].find((m) => m[1] !== id); // the next line is another one's
  return stripHtml((/class="[^"]*offer-display-feature-text-message[^"]*"[^>]*>([\s\S]*?)<\/(?:span|div|a)>/i.exec(next ? box.slice(0, next.index) : box) || [])[1] || '').replace(/\s+/g, ' ').trim();
};

export function parseBadges(html, ranks = []) {
  const badges = [];
  if (/Amazon's\s*Choice|ac-badge-rectangle/i.test(boxOf(html, 'acBadge_feature_div'))) badges.push("Amazon's Choice");
  if (ranks.includes(1) || /p13n-best-seller-badge|#1\s+Best\s+Seller/i.test(boxOf(html, 'zeitgeistBadge_feature_div'))) badges.push('Best Seller');
  if (/Small\s+Business\s+badge|small-business-badge/i.test(html)) badges.push('Small Business');
  if (/Climate\s+Pledge\s+Friendly/i.test(boxOf(html, 'climatePledgeFriendly[^"]*'))) badges.push('Climate Pledge');
  return badges;
}

export function parsePromoFields(html, price = 0) {
  const couponM = /(?:Save|Apply)\s+(\d{1,2})%\s+(?:with\s+)?coupon|id="couponText[^"]*"[^>]*>[\s\S]{0,80}?(\d{1,2})%/i.exec(html);
  let couponPct = couponM ? (Number.parseInt(couponM[1] || couponM[2], 10) || 0) : 0;
  if (!couponPct && price > 0) {
    const dollarM = /(?:Save|Apply)\s+(?:\$|£|&pound;)(\d+(?:\.\d{1,2})?)\s+(?:with\s+)?coupon|id="couponText[^"]*"[^>]*>[\s\S]{0,80}?(?:\$|£|&pound;)(\d+(?:\.\d{1,2})?)/i.exec(html);
    const dOff = dollarM ? Number.parseFloat(dollarM[1] || dollarM[2]) : 0;
    if (dOff > 0 && dOff < price) couponPct = Math.min(90, Math.max(1, Math.round((dOff / price) * 100)));
  }
  const hasDeal = />\s*(?:Limited\s+time\s+deal|Lightning\s+Deal|Deal\s+of\s+the\s+Day|Black\s+Friday\s+Deal|Prime\s+Big\s+Deal)\s*</i.test(boxOf(html, 'dealBadge[^"]*') + boxOf(html, 'corePriceDisplay_desktop_feature_div'));
  const snsM = /Subscribe\s*(?:&amp;|&)\s*Save[\s\S]{0,160}?(\d{1,2})%/i.exec(html);
  const snsPct = snsM ? (Number.parseInt(snsM[1], 10) || 0) : 0;
  return { couponPct, hasDeal, snsPct };
}

export function decodeEntities(s) {
  return String(s || '')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&#0*34;|&#x0*22;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(BIDI_MARK_RE, ' ');
}

/**
 * Newer US detail pages ("Amazon Devices" style) render the specification block through the
 * `mars-tech-specs_feature_div` React component. Its props attribute is an HTML-entity-encoded
 * JSON document holding `{ key, label, value }` specs. Returns a label -> value map (empty when
 * the component is absent).
 */
export function parseMarsSpecs(html) {
  const str = String(html || '');
  const blockI = str.indexOf('id="mars-tech-specs_feature_div"');
  if (blockI < 0) return {};
  const chunk = str.slice(blockI, blockI + 200000);
  const m = /\bprops="([\s\S]{200,200000}?)"\s+await-children/i.exec(chunk)
    || /\bprops="([\s\S]{200,200000}?)"\s*>/i.exec(chunk);
  if (!m) return {};
  let parsed;
  try {
    parsed = JSON.parse(decodeEntities(m[1]));
  } catch {
    return {};
  }
  const out = {};
  const put = (key, value) => {
    if (!key || !value || typeof value !== 'string') return;
    const k = key.toLowerCase();
    if (!(k in out)) out[k] = value.trim();
  };
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) { for (const x of node) walk(x, depth + 1); return; }
    if (typeof node.key === 'string' && typeof node.value === 'string') {
      put(node.label || '', node.value);
      put(node.key, node.value);
    }
    for (const v of Object.values(node)) walk(v, depth + 1);
  };
  walk(parsed, 0);
  return out;
}

export function parseDetailBulletsMap(html) {
  const out = {};
  const add = (rawK, rawV) => {
    const k = stripHtml(rawK).replace(/[:\s]+$/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const v = stripHtml(rawV).replace(/\s+/g, ' ').trim();
    if (k && v && !out[k]) out[k] = v;
  };
  const blocks = [
    (/id="detailBullets_feature_div"[\s\S]{0,16000}?<\/ul>/i.exec(html) || [])[0] || '',
    (/id="productDetails_techSpec_section_1"[\s\S]{0,16000}?<\/table>/i.exec(html) || [])[0] || '',
    (/id="productDetails_detailBullets_sections1"[\s\S]{0,16000}?<\/table>/i.exec(html) || [])[0] || '',
    (/id="productDetails_db_sections"[\s\S]{0,16000}?<\/table>/i.exec(html) || [])[0] || '',
    (/id="productOverview_feature_div"[\s\S]{0,8000}?<\/table>/i.exec(html) || [])[0] || '',
  ];
  for (const m of html.matchAll(/<th[^>]*class="[^"]*prodDetSectionEntry[^"]*"[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*class="[^"]*prodDetAttrValue[^"]*"[^>]*>([\s\S]*?)<\/td>/gi)) {
    add(m[1], m[2]);
  }
  for (const blk of blocks) {
    if (!blk) continue;
    for (const m of blk.matchAll(/<tr[^>]*>[\s\S]{0,80}?<(?:th|td)[^>]*>([\s\S]*?)<\/(?:th|td)>\s*<td[^>]*>([\s\S]*?)<\/td>/gi)) {
      add(m[1], m[2]);
    }
    for (const m of blk.matchAll(/<span[^>]*class="[^"]*a-text-bold[^"]*"[^>]*>([\s\S]*?)<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/gi)) {
      add(m[1], m[2]);
    }
  }
  return out;
}

export function parseDimensionsAndIds(html, mars = {}) {
  const dimM = /(?:Product\s+Dimensions|Package\s+Dimensions|Item\s+Package\s+Dimensions(?:\s*L\s*x\s*W\s*x\s*H)?|Item\s+Dimensions|Assembled\s+Product\s+Dimensions)[\s\S]{0,220}?>\s*([\d.]+(?:&#34;|&quot;|["\u201d])?[LWDH]?\s*[x\u00d7]\s*[\d.]+(?:&#34;|&quot;|["\u201d])?[LWDH]?(?:\s*[x\u00d7]\s*[\d.]+(?:&#34;|&quot;|["\u201d])?[LWDH]?)?\s*(?:inches|in|cm|mm)?)(?:\s*;[^<]{0,40})?\s*</i.exec(html);
  let dimensions = dimM ? stripHtml(dimM[1]).replace(/&#34;|&quot;/g, '"').trim().slice(0, 60) : '';
  if (!dimensions) {
    const dimFallback = /(?:Product|Package|Item|Assembled\s+Product)\s+Dimensions[\s\S]{0,350}?>\s*([\d.]+[^<]{2,45}?(?:inches|in|cm|mm|"))\s*</i.exec(html);
    if (dimFallback) dimensions = stripHtml(dimFallback[1]).replace(/&#34;|&quot;/g, '"').trim().slice(0, 60);
  }
  if (!dimensions) {
    const dimMars = mars['product dimensions'] || mars['package dimensions'] || mars['item dimensions'] || mars['assembled product dimensions'] || mars['schema:attr:size'] || mars['size'] || '';
    const dm = /([\d.]+\s*(?:"|”|''|in\.?|inch(?:es)?|cm|mm)?\s*[x×]\s*[\d.]+\s*(?:"|”|''|in\.?|inch(?:es)?|cm|mm)?\s*[x×]\s*[\d.]+\s*(?:"|”|''|in\.?|inch(?:es)?|cm|mm)?)/i.exec(dimMars);
    if (dm) dimensions = dm[1].replace(/\s+/g, ' ').trim().slice(0, 60);
  }
  const modelM = /(?:Item\s+model\s+number|Model\s+Number)[\s\S]{0,140}?>\s*([A-Za-z0-9][A-Za-z0-9 \-_.\/]{0,38}[A-Za-z0-9])\s*</i.exec(html);
  const rawModel = modelM ? stripHtml(modelM[1]).slice(0, 40) : String(mars['item model number'] || mars['model number'] || mars['catalog:itemmodelnumber'] || '').slice(0, 40);
  const modelNumber = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawModel.trim()) ? '' : rawModel;
  const upcM = /\b(?:UPC|EAN|GTIN|UPC EAN)\b[\s\S]{0,140}?>\s*(\d{8,14})(?:\s+\d{8,14})*\s*</i.exec(html);
  const upcEan = upcM ? upcM[1] : (/\b\d{8,14}\b/.exec(String(mars['upc'] || mars['ean'] || mars['gtin'] || mars['upc ean'] || '')) || [''])[0];
  return { dimensions, modelNumber, upcEan };
}

const bare = (url) => String(url || '').replace(/\\\//g, '/').replace(/\._[A-Z0-9,_]+_\.(jpg|jpeg|png|webp)/i, '.$1');
export function parseGalleryImages(html) {
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    let url = String(raw || '').trim().replace(/\\\//g, '/').replace(/&amp;/g, '&');
    if (!/^https:\/\//i.test(url)) return;
    if (/\._AC_US|\._SX|\._SY|\._SS|\._SR|\._QL|\._AC_UL/i.test(url)) return;
    url = url.replace(/\._[A-Z0-9,_]+_\.(jpg|jpeg|png|webp)/i, '.$1').slice(0, 500);
    if (seen.has(url)) return;
    seen.add(url);
    if (out.length < IMAGE_MAX) out.push(url);
  };
  const mainM = /id="landingImage"[^>]*\bsrc="(https:\/\/[^"]+)"/i.exec(html)
    || /id="landingImage"[^>]*\bdata-old-hires="(https:\/\/[^"]+)"/i.exec(html);
  // One picture comes in two sizes, each under a name of its own: only the bigger one counts.
  const both = [...html.matchAll(/"(hiRes|large)"\s*:\s*(?:null|"(https:\/\/[^"]+)")/gi)].map((m) => [m[1].toLowerCase(), m[2] || '']);
  const pictures = [];
  let open = null;
  for (const [size, url] of both) {
    if (!open || open[size] !== undefined) { open = {}; pictures.push(open); }
    open[size] = url;
  }
  const small = new Map(pictures.map((p) => [bare(p.large), p.hires]).filter(([l, h]) => l && h));
  if (mainM) add(small.get(bare(mainM[1])) || mainM[1]);
  for (const p of pictures) add(p.hires || p.large);
  return out;
}

export function parseMainImage(html) {
  return parseGalleryImages(html)[0] || '';
}

export function parseListingMedia(html) {
  const bulletsBlock = (/id="feature-bullets"[\s\S]{0,5000}?<\/div>/i.exec(html) || [])[0]
    || (/id="productFactsDesktopExpander"[\s\S]{0,6000}?<\/ul>/i.exec(html) || [])[0]
    || '';
  const bulletCount = (bulletsBlock.match(/<li[^>]*>/gi) || []).length;
  const galleryCount = parseGalleryImages(html).length;
  const hiRes = galleryCount > 0 ? [] : (html.match(/"hiRes"\s*:\s*"https:\/\/[^"]+"/gi) || []);
  const imageCount = galleryCount > 0
    ? galleryCount
    : (hiRes.length > 0 ? new Set(hiRes).size : (html.match(/class="[^"]*imageThumbnail[^"]*"/gi) || []).length);
  const hasVideo = /"videoCount"\s*:\s*[1-9]|"videos"\s*:\s*\[\s*\{|"isVideo"\s*:\s*true|data-video-url="https:/i.test(html);
  return { bulletCount, imageCount, hasVideo };
}

export function parseVariationMap(html) {
  const m = /"dimensionValuesDisplayData"\s*:\s*(\{[\s\S]{2,12000}?\})\s*,\s*"[a-zA-Z]/.exec(html);
  if (!m) return {};
  try {
    const raw = JSON.parse(m[1]);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out = {};
    let n = 0;
    for (const [asin, vals] of Object.entries(raw)) {
      if (n >= 50) break;
      const a = String(asin || '').trim().toUpperCase();
      if (!ASIN_RE.test(a) || !Array.isArray(vals)) continue;
      out[a] = vals.map((v) => String(v || '').trim().slice(0, 48)).filter(Boolean);
      n += 1;
    }
    return out;
  } catch {
    return {};
  }
}

export function parseChildAsins(html, selfAsin) {
  // Only what the choice of colours and sizes itself names: an "asin" elsewhere on the page is mostly another product.
  const matches = html.match(/data-defaultasin="([A-Z0-9]{10})"/gi) || [];
  const all = [...Object.keys(parseVariationMap(html)), ...matches.map((x) => x.slice(-11, -1))]
    .map((a) => a.toUpperCase())
    .filter((a) => a !== selfAsin);
  return [...new Set(all)].slice(0, 20);
}

export function parseBoughtCount(text) {
  const m = /(\d+(?:\.\d+)?)\s*([kKmM])?\+?\s+bought\s+in\s+past\s+month/i.exec(String(text || ''));
  if (!m) return 0;
  const n = Number.parseFloat(m[1]) || 0;
  const mul = m[2] ? (m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000) : 1;
  return Math.round(n * mul);
}

export function parseBulletTexts(html) {
  const block = (/id="feature-bullets"[\s\S]{0,6000}?<\/ul>/i.exec(html) || [])[0]
    || (/id="productFactsDesktopExpander"[\s\S]{0,6000}?<\/ul>/i.exec(html) || [])[0]
    || '';
  if (!block) return [];
  const items = [...block.matchAll(/<li[^>]*>[\s\S]{0,60}?<span[^>]*class="[^"]*a-list-item[^"]*"[^>]*>([\s\S]*?)<\/span>[\s\S]{0,40}?<\/li>/gi)];
  return items
    .map((m) => stripHtml(m[1]).replace(/&#34;|&quot;/g, '"').slice(0, 220))
    .filter((t) => t.length >= 8 && !/^make sure this fits/i.test(t))
    .slice(0, 5);
}

export function parseShippingAndPrime(html) {
  const shipM = /id="(?:mir-layout-DELIVERY_BLOCK|deliveryBlockMessage)"[\s\S]{0,1500}/i.exec(html);
  const shipTxt = stripHtml(shipM?.[0] || '');
  const isPrime = /a-icon-prime|aria-label="Amazon Prime"|prime-badge/i.test(shipM?.[0] || '')
    || /Prime\s+members|Free\s+delivery[\s\S]{0,80}?Prime/i.test(shipTxt)
    || undefined; // the page does not say
  const free = /FREE\s+(?:delivery|shipping|returns)/i.test(shipTxt);
  let shippingInfo = '';
  if (isPrime && free) shippingInfo = 'Prime Free Delivery';
  else if (isPrime) shippingInfo = 'Prime';
  else if (free) shippingInfo = 'Free Delivery';
  return { isPrime, shippingInfo };
}

export function parsePriceRange(html) {
  const matches = [...html.matchAll(/"priceAmount"\s*:\s*(\d+(?:\.\d{1,2})?)/gi)];
  const vals = matches
    .map((m) => Number.parseFloat(m[1]))
    .filter((n) => Number.isFinite(n) && n > 0 && n < 20000);
  if (vals.length < 2) return null;
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  return max > min ? { min, max } : null;
}

export function parseItemHighlights(html) {
  const block = (/id="productOverview_feature_div"[\s\S]{0,5000}?<\/table>/i.exec(html) || [])[0] || '';
  if (!block) return [];
  const rows = [...block.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  const out = [];
  for (const r of rows) {
    const tds = [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => stripHtml(x[1]));
    if (tds.length >= 2 && tds[0] && tds[1]) {
      out.push(`${tds[0]}: ${tds[1]}`.replace(/&#34;|&quot;/g, '"').slice(0, 80));
    }
    if (out.length >= 5) break;
  }
  return out;
}

export function parseAvailability(html) {
  const blockA = stripHtml((/id="availability"[\s\S]{0,2000}/i.exec(html) || [])[0] || '');
  const blockB = stripHtml((/id="availabilityInsideBuyBox_feature_div"[\s\S]{0,2000}/i.exec(html) || [])[0] || '');
  const block = `${blockA} ${blockB}`.trim();
  const hay = block || html.slice(0, 120000);
  const lowM = /Only\s+(\d+)\s+left\s+in\s+stock/i.exec(hay);
  if (lowM) {
    return { stockStatus: 'low_stock', stockQty: Number.parseInt(lowM[1], 10) || null };
  }
  if (/Currently\s+unavailable|Out\s+of\s+stock|Temporarily\s+out\s+of\s+stock/i.test(block)) {
    return { stockStatus: 'out_of_stock', stockQty: 0 };
  }
  if (/Pre-?order|This\s+item\s+will\s+be\s+released/i.test(block)) {
    return { stockStatus: 'preorder', stockQty: null };
  }
  if (/In\s+Stock|Usually\s+ships\s+within/i.test(block)) {
    return { stockStatus: 'in_stock', stockQty: null };
  }
  return { stockStatus: '', stockQty: null };
}

export function parseDescriptionText(html) {
  const block = (/<div[^>]*id="productDescription"[^>]*>([\s\S]{0,8000}?)<\/div>/i.exec(html) || [])[1]
    || (/<div[^>]*id="bookDescription_feature_div"[^>]*>([\s\S]{0,6000}?)<\/div>/i.exec(html) || [])[1]
    || '';
  const fromBlock = stripHtml(block).replace(/^id="[^"]+"[^>]*>\s*/i, '');
  if (fromBlock) return fromBlock.slice(0, 3000);
  // Current React detail pages omit the productDescription div entirely; the meta description is the only
  // server-rendered description text that survives.
  const meta = /<meta\s+name="description"\s+content="([^"]{40,})"/i.exec(html)?.[1] || '';
  // Mostly it is Amazon's own line for search engines, not the seller's text.
  return /amazon\.(?:com|co\.uk)|free delivery/i.test(meta) ? '' : stripHtml(meta).slice(0, 3000);
}

export function extractCategoryNodes(html, origin = `https://${AMAZON_HOST}`) {
  const seen = new Set();
  const nodes = [];
  const bsRe = /\/(?:gp\/bestsellers|zgbs)\/([a-z0-9-]+)\/(\d{5,14})\b/gi;
  let m;
  while ((m = bsRe.exec(html)) && nodes.length < 12) {
    const dept = m[1].toLowerCase();
    const id = m[2];
    if (/^(books|digital-text|kindle|audible|movies-tv|music|gift-cards|magazines|mobile-apps)$/.test(dept)) continue;
    if (!seen.has(id)) {
      seen.add(id);
      nodes.push({ nodeId: id, url: `${origin}/gp/bestsellers/${dept}/${id}` });
    }
  }
  const bcBlock = /id="wayfinding-breadcrumbs_feature_div"[\s\S]{0,4000}/i.exec(html)?.[0] || '';
  const refBlock = /id="s-refinements"[\s\S]{0,12000}/i.exec(html)?.[0] || '';
  const nodeRe = /[?&](?:node=|rh=n%3A|rh=n:)(\d{5,14})\b/gi;
  for (const src of [bcBlock, refBlock]) {
    while ((m = nodeRe.exec(src)) && nodes.length < 12) {
      const id = m[1];
      if (!seen.has(id)) {
        seen.add(id);
        nodes.push({ nodeId: id, url: `${origin}/s?rh=n%3A${id}&s=exact-aware-popularity-rank` });
      }
    }
  }
  return nodes;
}

export function isNonFbaSkip({ asin = '', category = '', title = '', url = '' } = {}) {
  if (asin && ISBN10_RE.test(String(asin).trim().toUpperCase())) return true;
  if (category && /^(books|kindle store|kindle ebooks?|audible.*|digital music|movies & tv|prime video|apps & games|gift cards|magazine subscriptions|amazon devices)(\s*>|$)|\b(kindle store|kindle ebooks?|audible audiobooks?)\b/i.test(String(category).trim())) return true;
  if (title && /\[(dvd|blu-ray|4k|vhs|audio\s*cd|cd|vinyl|mp3|kindle|paperback|hardcover|audiobook)\]|\b(kindle edition|audible audiobook|audio cd|blu-ray|a memoir of)\b/i.test(String(title).trim())) return true;
  if (url && /\/(?:books|kindle-store|digital-text|audible|ebooks?|gift-cards|magazines|mobile-apps)(?:\/|$|\?)/i.test(String(url))) return true;
  return false;
}

export const CAPTCHA_RE = /validateCaptcha|Type the characters you see|sorry, we just need to make sure you're not a robot/i;
export const NOT_FOUND_RE = /Page Not Found|Looking for something\?|We're sorry\. The Web address you entered|Sorry! We couldn't find that page/i;

/**
 * Parse a US product detail page HTML into the Worker V2 full-detail product object.
 * Returns null when no product title is present.
 */
export function parseProductPage(url, html) {
  const u = new URL(url);
  const market = u.hostname === 'www.amazon.co.uk' ? 'UK' : 'US';
  const asinFromUrl = extractCanonicalAsin(url);
  const str = String(html || '');
  const title = stripHtml((/<span[^>]*id="productTitle"[^>]*>([\s\S]*?)<\/span>/i.exec(str) || [])[1] || '').slice(0, 200);
  if (!title) return null;

  const asin = asinFromUrl;
  // Normalize bidi marks once so every downstream value regex sees a plain space after `>`.
  const specStr = stripBidiMarks(str);
  const detailMap = parseDetailBulletsMap(specStr);
  const detailGet = (...labels) => {
    for (const l of labels) {
      const v = detailMap[String(l).toLowerCase()];
      if (v) return v;
    }
    return '';
  };
  const marsSpecs = parseMarsSpecs(str);
  const marsGet = (...labels) => {
    for (const l of labels) {
      const v = marsSpecs[String(l).toLowerCase()];
      if (v) return v;
    }
    return '';
  };
  const bylineFull = (/<(?:a|span|div)[^>]*id="bylineInfo"[^>]*>[\s\S]*?<\/(?:a|span|div)>/i.exec(str) || [])[0] || '';
  const bylineInner = (/<(?:a|span|div)[^>]*id="bylineInfo"[^>]*>([\s\S]*?)<\/(?:a|span|div)>/i.exec(bylineFull) || [])[1] || '';
  const bylineText = stripHtml(bylineInner);
  const isBrandRegistered = /^Visit the\s+.+\s+Store$/i.test(bylineText)
    || /href="[^"]*\/stores\//i.test(bylineFull)
    || /id="aplusBrandStory_feature_div"[^>]*>[\s\S]{40,}?<div/i.test(str);
  const storeSlug = decodeURIComponent((/href="[^"]*\/stores\/([^\/?"#]{2,60})\//i.exec(bylineFull) || [])[1] || '').replace(/[-_+]+/g, ' ').trim();
  const bylineAria = (/aria-label="([^"]{2,80})"/i.exec(bylineFull) || [])[1] || '';
  const ldBrand = (/"brand"\s*:\s*\{\s*"@type"\s*:\s*"Brand"\s*,\s*"name"\s*:\s*"([^"]{2,60})"/i.exec(str) || [])[1] || '';
  const rawBrand = bylineInner
    || bylineAria
    || storeSlug
    || (/<tr[^>]*class="[^"]*\bpo-brand\b[^"]*"[^>]*>[\s\S]{0,200}?<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/i.exec(str) || [])[1]
    || (/<th[^>]*>\s*Brand\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/i.exec(specStr) || [])[1]
    || detailGet('brand', 'brand name')
    || marsGet('brand')
    || ldBrand
    || (/"brand"\s*:\s*"([A-Za-z0-9 &.,'-]{2,60})"/i.exec(str) || [])[1]
    || (/data-brand="([^"]{2,60})"/i.exec(str) || [])[1]
    || '';
  const brand = stripHtml(rawBrand.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' '))
    .replace(/^Visit the\s+|\s+Store$|^Brand:\s*/gi, '')
    .trim()
    .slice(0, 100);
  const rawMfg = (/<th[^>]*>\s*Manufacturer\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/i.exec(specStr) || [])[1]
    || (/>\s*Manufacturer\s*(?::|&#8207;|\s)*<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/i.exec(specStr) || [])[1]
    || detailGet('manufacturer', 'brand')
    || marsGet('manufacturer', 'catalog:publisher')
    || '';
  const manufacturer = stripHtml(rawMfg).slice(0, 100);
  const rawOrigin = (/<th[^>]*>\s*(?:Country\s+of\s+Origin|Made\s+in)\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/i.exec(specStr) || [])[1]
    || (/>\s*(?:Country\s+of\s+Origin|Made\s+in)\s*(?::|&#8207;|\s)*<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/i.exec(specStr) || [])[1]
    || detailGet('country of origin', 'made in', 'country/region of origin')
    || marsGet('country of origin')
    || '';
  const countryOfOrigin = stripHtml(rawOrigin).slice(0, 60);

  const bcBlock = (/<div[^>]*id="wayfinding-breadcrumbs_feature_div"[^>]*>([\s\S]{0,8000}?)<\/div>/i.exec(str) || [])[1] || '';
  const bcLinks = [...bcBlock.matchAll(/<a[^>]*>([\s\S]*?)<\/a>/gi)].map((x) => stripHtml(x[1])).filter(Boolean);
  const bcNodeIds = [...bcBlock.replace(/&amp;/g, '&').matchAll(/[?&]node=(\d{4,15})/gi)].map((x) => x[1]);
  const browseNodeId = bcNodeIds.length ? bcNodeIds[bcNodeIds.length - 1] : '';
  const bsrNodeIds = [...str.matchAll(/\/gp\/bestsellers\/[^/"'?]+\/(\d{4,15})/gi)].map((x) => x[1]);
  const subBrowseNodeId = bsrNodeIds.length > 0 ? bsrNodeIds[0] : '';
  let category = bcLinks.length ? bcLinks[bcLinks.length - 1].slice(0, 80) : '';
  const categoryPath = bcLinks.length ? bcLinks.join(' > ').slice(0, 220) : '';
  // React detail pages dropped the wayfinding breadcrumb; the <title> suffix ("... : Electronics") still
  // carries the top-level department.
  if (!category) {
    const titleTag = (/<title>([\s\S]{10,400}?)<\/title>/i.exec(str) || [])[1] || '';
    const metaTitle = (/<meta\s+name="title"\s+content="([^"]{10,600})"/i.exec(str) || [])[1] || '';
    const deptM = /:\s*([A-Z][A-Za-z &,'-]{2,40})\s*$/.exec(stripHtml(titleTag))
      || /:\s*([A-Z][A-Za-z &,'-]{2,40})\s*$/.exec(stripHtml(metaTitle));
    if (deptM) category = deptM[1].trim().slice(0, 80);
  }

  const price = parseMainPrice(str);
  const listPrice = parseListPrice(str);
  const acrScope = (/id="averageCustomerReviews"[\s\S]{0,3000}/i.exec(str) || [])[0] || '';
  const rM = /id="acrPopover"[^>]*title="\s*(\d(?:\.\d)?)\s+out\s+of\s+5/i.exec(str)
    || /data-hook="rating-out-of-text"[^>]*>\s*(\d(?:\.\d)?)\s+out\s+of\s+5/i.exec(str)
    || /(\d(?:\.\d)?)\s+out\s+of\s+5/i.exec(acrScope)
    || /(\d(?:\.\d)?)\s+out\s+of\s+5/i.exec(str);
  const ratingVal = rM ? Number.parseFloat(rM[1]) : 0;
  const rating = Number.isFinite(ratingVal) && ratingVal >= 0 && ratingVal <= 5 ? ratingVal : 0;
  const revM = /id="acrCustomerReviewText"[^>]*>\s*\(?\s*([\d,]+)/i.exec(str)
    || /([\d,]+)\s+(?:global\s+)?ratings?/i.exec(str);
  const reviewCount = revM ? Number.parseInt(revM[1].replace(/,/g, ''), 10) : 0;
  const { bsr, bsrCategory, subBsr, subCategory } = parseSubBsr(str, market);
  if (!category && bsrCategory) category = bsrCategory;
  const rootCategory = (bcLinks.length ? bcLinks[0] : category || bsrCategory || '').slice(0, 80);
  const { buyBoxSeller, buyBoxSellerId } = parseBuyBox(str);
  const ratingBreakdown = parseRatingBreakdown(str);
  const badges = parseBadges(str, [bsr, subBsr]);
  const { couponPct, hasDeal, snsPct } = parsePromoFields(str, price);
  const { dimensions, modelNumber, upcEan: rawUpc } = parseDimensionsAndIds(specStr, { ...detailMap, ...marsSpecs });
  const upcEan = rawUpc || (/\b\d{8,14}\b/.exec(detailGet('upc', 'ean', 'gtin', 'upc ean')) || [''])[0];
  const { bulletCount, imageCount, hasVideo } = parseListingMedia(str);
  const childAsins = parseChildAsins(str, asin);
  const variationMap = parseVariationMap(str);
  const hasBrandStory = /id="aplusBrandStory_feature_div"[^>]*>[\s\S]{40,}?<div/i.test(str);
  const returnPolicy = buyBoxLine(str, 'returnsInfoFeature_feature_div').replace(/^returns$/i, '').slice(0, 80);
  const isAmazon1P = /^amazon(?:\.com|\.co\.uk)?(?:\s+(?:services\s+llc|eu\s+s\.?a\.?r\.?l\.?))?$/i.test(buyBoxSeller) || buyBoxSellerId === 'ATVPDKIKX0DER' || buyBoxSellerId === 'A3P5ROKL5A1OLE';
  const hasAplus = /id="aplus"|class="[^"]*aplus-v2/i.test(str);
  const images = parseGalleryImages(str);
  const imageUrl = images[0] || '';

  let weightLbs = 0;
  const wtM = /(?:Item Weight|Package Weight|Weight)[\s\S]{0,140}?>\s*([\d.,]+)\s*(pounds?|lbs?|ounces?|oz|kilograms?|kg|grams?|g)\b/i.exec(specStr);
  const wtSrc = wtM ? `${wtM[1]} ${wtM[2]}` : marsGet('item weight', 'package weight', 'weight', 'schema:attr:weight');
  const wtSrcM = /([\d.,]+)\s*(pounds?|lbs?|ounces?|oz|kilograms?|kg|grams?|g)\b/i.exec(wtSrc);
  if (wtSrcM) {
    const wVal = Number.parseFloat(wtSrcM[1].replace(/,/g, '')) || 0;
    const unit = wtSrcM[2].toLowerCase();
    if (/^(oz|ounce)/.test(unit)) weightLbs = +(wVal / 16).toFixed(2);
    else if (/^(kg|kilogram)/.test(unit)) weightLbs = +(wVal * 2.20462).toFixed(2);
    else if (/^(g|gram)/.test(unit)) weightLbs = +(wVal * 0.00220462).toFixed(2);
    else weightLbs = +wVal.toFixed(2);
  }
  const sizeTier = weightLbs > 0 ? (weightLbs <= 1 ? 'Small Standard' : weightLbs <= 20 ? 'Large Standard' : 'Oversize') : '';
  const offM = /(?:New|Other\s+sellers)\s*\((\d+)\)/i.exec(str);
  const sellerCount = offM ? Math.min(499, Math.max(1, Number.parseInt(offM[1], 10))) : 0; // 0 = the page does not say
  const dfaM = /(?:Date First Available|Publication date|Release date)[\s\S]{0,260}?([A-Za-z]+\s+\d{1,2},\s+\d{4}|\d{1,2}\s+[A-Za-z]+\s+\d{4})/i.exec(specStr)
    || /"Date First Available"\s*:\s*"([^"]{6,32})"/i.exec(str)
    || /dateFirstAvailable[\s\S]{0,120}?([A-Za-z]+\s+\d{1,2},\s+\d{4}|\d{1,2}\s+[A-Za-z]+\s+\d{4})/i.exec(str);
  const dfaMars = detailGet('date first available', 'publication date', 'release date') || marsGet('date first available', 'catalog:product_site_launch_date');
  const listingAge = dfaM ? stripHtml(dfaM[1]).trim().slice(0, 48) : (/([A-Za-z]+\s+\d{1,2},\s+\d{4})/.exec(dfaMars) || [dfaMars.trim() || ''])[0].slice(0, 48);
  const varCount = new Set([asin, ...childAsins, ...Object.keys(variationMap), ...[...str.matchAll(/data-defaultasin="([A-Z0-9]{10})"/gi)].map((m) => m[1].toUpperCase())]).size;
  const { stockStatus, stockQty } = parseAvailability(str);
  const socialProofBlock = (/id="social-proofing-faceout-title-tk_bought"[^>]*>([\s\S]{0,600}?)<\/(?:span|div)>/i.exec(str) || [])[1]
    || (/id="socialProofingAsinFaceout_feature_div"[^>]*>([\s\S]{0,1200}?)<\/div>/i.exec(str) || [])[1]
    || '';
  const boughtPastMonth = parseBoughtCount(stripHtml(socialProofBlock)) || parseBoughtCount(str);
  const bulletTexts = parseBulletTexts(str);
  const descriptionText = parseDescriptionText(str);
  const { isPrime, shippingInfo } = parseShippingAndPrime(str);
  const priceRange = parsePriceRange(str);
  const itemHighlights = parseItemHighlights(str);

  let finalDimensions = dimensions;
  if (!finalDimensions && itemHighlights.length > 0) {
    const dimHl = itemHighlights.find((x) => /^(?:Product|Package|Item)\s+Dimensions/i.test(x));
    if (dimHl) finalDimensions = dimHl.split(':').slice(1).join(':').trim().slice(0, 60);
  }
  let finalBrand = brand;
  if (!finalBrand && itemHighlights.length > 0) {
    const brHl = itemHighlights.find((x) => /^Brand:\s*/i.test(x));
    if (brHl) finalBrand = brHl.replace(/^Brand:\s*/i, '').trim().slice(0, 100);
  }
  const isFrequentlyReturned = /Frequently\s+returned\s+item/i.test(str);
  const rawParentAsin = ((/"parentAsin"\s*:\s*"([A-Z0-9]{9}[A-Z0-9])"/i.exec(str) || [])[1] || '').toUpperCase();
  const parentAsin = rawParentAsin && rawParentAsin !== asin ? rawParentAsin : '';
  const partNumber = stripHtml(
    (/<th[^>]*>\s*(?:Mfr\.?\s+)?Part\s+Number\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/i.exec(specStr) || [])[1]
    || (/>\s*(?:Mfr\.?\s+)?Part\s+Number\s*(?::|&#8207;|\s)*<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/i.exec(specStr) || [])[1]
    || (/\bMfr\.?\s+Part\s+Number\b[\s\S]{0,120}?<td[^>]*>([\s\S]*?)<\/td>/i.exec(specStr) || [])[1]
    || detailGet('part number', 'mfr part number', 'mfr. part number', 'manufacturer part number', 'item part number')
    || marsGet('part number')
    || ''
  ).slice(0, 60);
  const shipsFrom = (buyBoxLine(str, 'fulfillerInfoFeature_feature_div') || stripHtml(
    (/id="tabular-buybox"[\s\S]{0,1200}?Ships\s+from[\s\S]{0,200}?<span[^>]*>([\s\S]*?)<\/span>/i.exec(str) || [])[1]
    || (/Ships\s+from\s*<\/(?:span|td|th)>[\s\S]{0,160}?<span[^>]*class="[^"]*offer-display-feature-text-message[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(str) || [])[1]
    || (isAmazon1P ? (market === 'UK' ? 'Amazon' : 'Amazon.com') : '')
  )).slice(0, 80);
  const isFba = isAmazon1P || (shipsFrom ? /^amazon/i.test(shipsFrom) : undefined); // unknown is not "yes"
  const ppuM = /id="corePriceDisplay_desktop_feature_div"[\s\S]{0,2000}?\(\s*((?:\$|£|&pound;)[\d,.]+\s*\/\s*[A-Za-z0-9 ]{1,20})\s*\)/i.exec(str);
  const pricePerUnit = ppuM ? stripHtml(ppuM[1]).slice(0, 32) : '';
  const unitHl = itemHighlights.find((x) => /^(?:Unit Count|Number of Items):\s*/i.test(x));
  const unitCount = stripHtml(
    (/<th[^>]*>\s*Unit\s+Count\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/i.exec(specStr) || [])[1]
    || (unitHl ? unitHl.split(':').slice(1).join(':').trim() : '')
    || marsGet('unit count', 'number of items', 'units')
  ).slice(0, 40);

  return {
    marketplace: market,
    asin,
    parentAsin,
    title,
    brand: finalBrand,
    manufacturer,
    countryOfOrigin,
    isBrandRegistered,
    category,
    rootCategory,
    categoryPath,
    browseNodeId,
    subBrowseNodeId,
    price,
    listPrice,
    pricePerUnit,
    unitCount,
    bsr,
    bsrCategory,
    subBsr,
    subCategory,
    buyBoxSeller,
    buyBoxSellerId,
    shipsFrom,
    rating,
    reviewCount,
    ratingBreakdown,
    sellerCount,
    isAmazon1P,
    isFba,
    isPrime,
    shippingInfo,
    hasAplus,
    hasBrandStory,
    returnPolicy,
    imageUrl,
    images,
    weightLbs,
    dimensions: finalDimensions,
    sizeTier,
    listingAge,
    variationCount: varCount,
    childAsins,
    variationMap,
    priceRange,
    badges,
    isFrequentlyReturned,
    couponPct,
    hasDeal,
    snsPct,
    bulletCount,
    bulletTexts,
    description: descriptionText,
    imageCount,
    hasVideo,
    itemHighlights,
    modelNumber,
    partNumber,
    upcEan,
    stockStatus,
    stockQty,
    boughtPastMonth,
    sourceMarket: u.hostname,
  };
}
