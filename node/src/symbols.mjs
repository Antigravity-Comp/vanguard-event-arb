// Symbol canonicalization, semantic event-cluster grouping, and crypto strike barrier parsing
// for Vanguard Event Arb (predicted-predictions-week-01).

import { createHash } from 'node:crypto';

export function toPredictedPolymarketSymbol(slug, side, tokenId) {
  const normalizedSide = String(side).toUpperCase() === 'NO' ? 'NO' : 'YES';
  const suffix = `_${normalizedSide}.POLYMARKET`;
  let stem = String(slug)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const maxStem = 64 - suffix.length;
  if (stem.length > maxStem) {
    const digest8 = createHash('sha256')
      .update(`${stem}:${tokenId}`, 'utf8')
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    stem = `${stem.slice(0, maxStem - 9).replace(/_+$/, '')}_${digest8}`;
  }
  return `${stem}${suffix}`;
}

export function toPredictedKalshiSymbol(ticker, side) {
  const normalizedSide = String(side).toUpperCase() === 'NO' ? 'NO' : 'YES';
  const suffix = `_${normalizedSide}.KALSHI`;
  let stem = String(ticker)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const maxStem = 64 - suffix.length;
  if (stem.length > maxStem) {
    const digest8 = createHash('sha256')
      .update(stem, 'utf8')
      .digest('hex')
      .slice(0, 8)
      .toUpperCase();
    stem = `${stem.slice(0, maxStem - 9).replace(/_+$/, '')}_${digest8}`;
  }
  return `${stem}${suffix}`;
}

/**
 * Groups contracts into semantic event clusters so correlated binary outcomes
 * (e.g., multiple Cuba regime/invasion markets or multiple BTC strikes) never stack tail risk.
 */
export function classifyEventCluster(symbol, question = '') {
  const text = `${symbol} ${question}`.toUpperCase();
  if (text.includes('CUBA') || text.includes('DIAZ_CANEL') || text.includes('DAZ_CANEL')) return 'cuba_geopolitics';
  if (text.includes('VENEZUELA') || text.includes('MADURO') || text.includes('RODRGUEZ') || text.includes('RODRIGUEZ')) return 'venezuela_politics';
  if (text.includes('IRAN') || text.includes('ISRAEL')) return 'middle_east';
  if (text.includes('RUSSIA') || text.includes('UKRAINE') || text.includes('PUTIN')) return 'russia_ukraine';
  if (text.includes('CHINA') || text.includes('TAIWAN') || text.includes('JINPING')) return 'china_taiwan';
  if (text.includes('BANGLADESH') || text.includes('HASINA')) return 'bangladesh_politics';
  if (text.includes('BITCOIN') || text.includes('BTC')) return 'bitcoin_price';
  if (text.includes('ETHEREUM') || text.includes('ETH_')) return 'ethereum_price';
  if (text.includes('HYPERLIQUID') || text.includes('SOLANA')) return 'altcoin_price';
  if (text.includes('CLARITY_ACT') || text.includes('CRYPTO')) return 'crypto_policy';
  if (text.includes('FED_') || text.includes('INTEREST_RATE') || text.includes('RATE_CUT')) return 'fed_rates';
  if (text.includes('FRENCH') || text.includes('FRANCE') || text.includes('ATTAL') || text.includes('HOLLANDE') || text.includes('MLENCHON') || text.includes('BOUAMRANE')) return 'france_2027';
  if (text.includes('2028_DEMOCRATIC') || text.includes('2028_REPUBLICAN') || text.includes('2028_US_PRESIDEN') || text.includes('TRUMP_OUT')) return 'us_politics';
  if (text.includes('OPENAI') || text.includes('XAI') || text.includes('AI_MODEL') || text.includes('ANTHROPIC')) return 'ai_models';
  if (text.includes('H200') || text.includes('B300') || text.includes('RENTAL_PRICE')) return 'gpu_compute';
  if (text.includes('ELON_MUSK') || text.includes('TWEETS')) return 'elon_tweets';
  if (text.includes('GROSSIN') || text.includes('SPIDER_MAN') || text.includes('AVENGERS') || text.includes('WUTHERING')) return 'box_office';
  if (text.includes('NBA_') || text.includes('LAL_') || text.includes('FINALS')) return 'sports';
  // Fallback: first 3 tokens of symbol so distinct singletons get independent buckets
  return `id_${symbol.split('_').slice(0, 3).join('_').toLowerCase()}`;
}

function parseShorthandStrike(rawNum, suffix) {
  const cleaned = rawNum.replace(/PT/gi, '.').replace(/,/g, '');
  const val = Number(cleaned);
  if (!Number.isFinite(val) || val <= 0) return null;
  const mult = String(suffix || '').toUpperCase() === 'K' ? 1_000 : String(suffix || '').toUpperCase() === 'M' ? 1_000_000 : 1;
  return val * mult;
}

/**
 * Extracts underlying asset, barrier direction ('dip' | 'reach'), strike K, and contract side ('YES' | 'NO')
 * for crypto price-barrier contracts so we can compute exact first-passage touch probabilities.
 */
export function parseCryptoBarrier(symbol, question = '') {
  const side = symbol.endsWith('_NO.POLYMARKET') || symbol.endsWith('_NO.KALSHI') ? 'NO' : 'YES';
  const hay = `${question} ${symbol.replace(/_/g, ' ')}`;
  let asset = null;
  if (/\b(BITCOIN|BTC)\b/i.test(hay)) asset = 'BTC';
  else if (/\b(ETHEREUM|ETH)\b/i.test(hay)) asset = 'ETH';
  else if (/\b(SOLANA|SOL)\b/i.test(hay)) asset = 'SOL';
  else if (/\bHYPERLIQUID\b/i.test(hay)) asset = 'HYPE';
  if (!asset) return null;

  const dipMatch = hay.match(/\b(?:dip\s+to|below|under)\s+\$?([0-9]+(?:(?:\.|PT)[0-9]+)?|,?[0-9]{3,})(K|M)?\b/i);
  if (dipMatch) {
    const strike = parseShorthandStrike(dipMatch[1], dipMatch[2]);
    if (strike) return { asset, direction: 'dip', strike, side };
  }

  const reachMatch = hay.match(/\b(?:reach|hit|above|over)\s+\$?([0-9]+(?:(?:\.|PT)[0-9]+)?|,?[0-9]{3,})(K|M)?\b/i);
  if (reachMatch) {
    const strike = parseShorthandStrike(reachMatch[1], reachMatch[2]);
    if (strike) return { asset, direction: 'reach', strike, side };
  }

  return null;
}
