// Worker V2 — product validation + identity re-verification.
import { ASIN_RE, ISBN10_RE } from './parser.js';

export const MIN_PRICE_CENTS = 50;
export const MAX_PRICE_CENTS = 1_000_000;

const HALAL_CORE_RE = new RegExp([
  '\\b(?:wine(?!\\s*(?:red|colou?r|tone))|beer(?:s)?|whisk(?:e)?y|vodka|rum|tequila|champagne|brandy|liquor|bourbon|scotch|alcoholic|cocktail shaker|beer mug|champagne flute|beer glass(?:es)?)\\b',
  '\\b(?:pork|bacon|lard|prosciutto|pepperoni|salami|carmine)\\b',
  '\\b(?:cigarette(?:s)?|cigar(?:s)?|tobacco|vape|vaping|e-cigarette(?:s)?|e-cig|nicotine|bong(?:s)?|cannabis|marijuana|thc|cbd(?: oil)?|rolling papers?|ashtray(?:s)?|hookah(?:s)?|shisha)\\b',
  '\\b(?:sex toys?|vibrator(?:s)?|dildo(?:s)?|erotic|erotica|porn(?:ography)?|nsfw|bdsm|bondage|fetish|adult novelty|stripper|butt plug|masturbator|fleshlight)\\b',
  '\\b(?:casino|roulette|blackjack|slot machines?|gambling|lottery|tarot|ouija|witchcraft|spell casting|horoscope|astrology|palm reading)\\b',
  '\\b(?:statue of (?:buddha|jesus|ganesh|shiva|krishna|mary|hanuman|lakshmi|vishnu)|buddha statue|hindu god|jesus statue|mary statue|religious statues?|pagan|sacrificial)\\b',
].join('|'), 'i');

const HALAL_CONTEXT_RE = new RegExp([
  '\\b(?:hip flask|liquor flask|whiskey flask|whisky flask|alcohol flask|pocket flask|flask with funnel)\\b',
  '\\b(?:gin glasses?|gin and tonic|gin & tonic|gin bottle|dry gin|london dry gin|gin set|sloe gin)\\b',
  '\\b(?:sake sets?|sake cups?|sake bottles?|sake glasses?|sake warmer|japanese sake|junmai|daiginjo|honjozo)\\b',
  '\\b(?:hard cider|alcoholic cider|cider making|home brew cider|homebrew cider)\\b',
  '\\b(?:cigar lighter|pipe lighter|torch lighter|butane lighter|jet lighter|windproof lighter|lighter fluid|lighter refill|electric lighter|flint lighter)\\b',
  '\\b(?:prayer altar|home altar|altar cloth(?:s)?|altar candles?|altar set|altar table|altar kit|altar bells?|buddhist altar|church altar)\\b',
  '\\b(?:buddha idol|hindu idol|idol statue|idol figurine|religious idol|ganesh idol|idol worship|prayer statue)\\b',
  '\\bham\\b(?!\\s+(?:radio|antenna|transceiver|operator|club|repeater))',
  '\\b(?:poker chips?|poker cards?|poker set|poker table|poker game|texas holdem|strip poker)\\b',
  '\\b(?:rosary beads?|rosary necklace|rosary bracelet|prayer beads|tasbih|crucifix necklace|crucifix pendant|wall crucifix|crucifix set)\\b',
  '\\b(?:sexy lingerie|erotic lingerie|explicit lingerie|seductive lingerie)\\b',
  '\\b(?:weed grinder|weed pipe|weed stash|weed edibles|smoking weed)\\b',
].join('|'), 'i');

const HALAL_CATEGORY_RE = /(beer,?\s*wine\s*&\s*spirits|alcoholic beverages?|wine making|beer brewing|home\s*brew|bar\s*&\s*wine tools|\bwine\b|\bbeer\b|\bwhisk(?:e)?y\b|\bvodka\b|\bliquor\b|\bchampagne\b|\btobacco\b|\bcigars?\b|\bhookah|\bvaping\b|\be-?cigarette|\badult novelty|\bsexual wellness|\berotica\b|\bcasino\b|\bgambling\b|\bpoker\b|\bpork\b|\bbacon\b|\bham\b|\bgelatin|\breligious (?:statues?|figurines?|items?)|statues?\s*&\s*figurines?|\btarot\b|\bastrology\b|\bhoroscope\b|\boccult\b|\bspirits\b)/i;

export function isHalalBlocked({ title = '', bullets = [], description = '', category = '', categoryPath = '' } = {}) {
  const catText = `${category || ''} ${categoryPath || ''}`.trim();
  if (catText && HALAL_CATEGORY_RE.test(catText)) return true;
  const bulletText = Array.isArray(bullets) ? bullets.join(' ') : String(bullets || '');
  let text = [title, bulletText, description].filter(Boolean).join(' \n ').toLowerCase();
  if (!text) return false;
  text = text.replace(/\balcohol[- ]free\b/g, '');
  if (HALAL_CORE_RE.test(text)) return true;
  if (HALAL_CONTEXT_RE.test(text)) return true;
  if (/\bgelatin(?:e|es)?\b/.test(text) && !/\b(?:halal|vegan|plant[- ]based|vegetarian|agar[- ]agar|pectin)\b/.test(text)) return true;
  if (/\brennet\b/.test(text) && !/\b(?:vegetable|microbial|plant[- ]based|vegetarian|non[- ]animal)\b[\s\w-]{0,20}\brennet\b/.test(text)) return true;
  return false;
}

export function isPriceInBounds(price) {
  const cents = Math.round((Number(price) || 0) * 100);
  if (!(cents > 0)) return true;
  return cents >= MIN_PRICE_CENTS && cents <= MAX_PRICE_CENTS;
}

export function isPriceAnomaly(parsed, priorCents) {
  const prior = Number(priorCents) || 0;
  const cur = Math.round((Number(parsed?.price) || 0) * 100);
  if (prior <= 0 || cur <= 0) return false;
  const diff = Math.abs(cur - prior);
  return diff / prior > 0.5;
}

export function isJunkTitle(title) {
  const t = String(title || '').trim();
  if (t.length < 10) return true;
  if (/^(?:title placeholder|undefined|null|n\/a|page not found|amazon\.com)$/i.test(t)) return true;
  if (/^(.)\1{9,}$/.test(t)) return true;
  return false;
}

export function validateIdentity(claimedAsin, canonicalAsin, parsedTitle) {
  const claimed = String(claimedAsin || '').trim().toUpperCase();
  const canonical = String(canonicalAsin || '').trim().toUpperCase();
  if (!ASIN_RE.test(claimed) || ISBN10_RE.test(claimed)) return { ok: false, reason: 'invalid_claimed_asin' };
  if (!canonical) return { ok: false, reason: 'missing_canonical_asin' };
  if (canonical !== claimed) return { ok: false, reason: `asin_redirect:${canonical}` };
  if (!parsedTitle || isJunkTitle(parsedTitle)) return { ok: false, reason: 'missing_or_junk_title' };
  return { ok: true, reason: '' };
}

export function validateProduct(parsed) {
  const flags = [];
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'no_product', flags: ['no_product'] };
  const asin = String(parsed.asin || '').toUpperCase();
  if (!ASIN_RE.test(asin) || ISBN10_RE.test(asin)) flags.push('invalid_asin');
  if (isJunkTitle(parsed.title)) flags.push('junk_title');
  const titleStr = String(parsed.title || '');
  if (titleStr) {
    const otherAsins = [...new Set(titleStr.match(/\bB0[A-Z0-9]{8}\b/g) || [])].filter((a) => ASIN_RE.test(a) && a !== asin);
    if (otherAsins.length > 0) flags.push('title_asin_mismatch');
  }
  if (!isPriceInBounds(parsed.price)) flags.push('price_out_of_bounds');
  if (parsed.listPrice && !isPriceInBounds(parsed.listPrice)) flags.push('list_price_out_of_bounds');
  if (isHalalBlocked({
    title: parsed.title,
    bullets: parsed.bulletTexts,
    description: parsed.description,
    category: parsed.category,
    categoryPath: parsed.categoryPath,
  })) flags.push('halal_blocked');
  if (!String(parsed.category || '').trim() && !String(parsed.title || '').trim()) flags.push('empty_category_title');
  if (Number.isFinite(Number(parsed.rating)) && (Number(parsed.rating) < 0 || Number(parsed.rating) > 5)) flags.push('rating_out_of_bounds');
  if (!Array.isArray(parsed.images) || parsed.images.length === 0 || !parsed.imageUrl) flags.push('missing_image');
  // Non-blocking quality warnings: HTML layout did not expose the field, product is still accepted.
  const warnings = [];
  if (!(Number(parsed.bsr) > 0)) warnings.push('missing_bsr');
  if (!String(parsed.category || '').trim() && !String(parsed.categoryPath || '').trim()) warnings.push('missing_category');
  return { ok: flags.length === 0, reason: flags[0] || '', flags, warnings };
}
