// Ultra-low-RSS (<30 MiB) live market data & instrument discovery feeds for Vanguard Event Arb.
// Uses lightweight node:https with socket reuse (avoiding undici WebStreams heap overhead)
// across predicted.gg, Polymarket Gamma + CLOB L2 books, Kalshi public markets, and Coinbase/Binance spot.

import https from 'node:https';
import { createGunzip, createInflate } from 'node:zlib';

import {
  classifyEventCluster,
  parseCryptoBarrier,
  toPredictedKalshiSymbol,
  toPredictedPolymarketSymbol,
} from './symbols.mjs';

const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const CLOB_BASE = 'https://clob.polymarket.com';
const KALSHI_BASE = 'https://api.elections.kalshi.com/trade-api/v2';

const SHARED_AGENT = new https.Agent({
  keepAlive: true,
  maxSockets: 4,
  maxFreeSockets: 2,
  timeout: 20_000,
});

export function httpsJson(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 15_000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const u = new URL(urlStr);
    const bodyBuf = body ? Buffer.from(body, 'utf8') : null;
    const req = https.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 443,
        path: `${u.pathname}${u.search}`,
        method,
        agent: SHARED_AGENT,
        headers: {
          accept: 'application/json',
          'accept-encoding': 'gzip, deflate',
          'user-agent': 'vanguard-event-arb/1.0',
          ...(bodyBuf ? { 'content-type': 'application/json', 'content-length': bodyBuf.length } : {}),
          ...headers,
        },
      },
      (res) => {
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        let stream = res;
        if (enc === 'gzip') {
          stream = res.pipe(createGunzip());
        } else if (enc === 'deflate') {
          stream = res.pipe(createInflate());
        }
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('error', rejectPromise);
        stream.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const err = new Error(`HTTP ${res.statusCode} ${u.hostname}${u.pathname}: ${text.slice(0, 280)}`);
            err.status = res.statusCode;
            err.bodyText = text;
            rejectPromise(err);
            return;
          }
          try {
            resolvePromise(text ? JSON.parse(text) : {});
          } catch (parseErr) {
            rejectPromise(parseErr);
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms on ${u.hostname}${u.pathname}`));
    });
    req.on('error', rejectPromise);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function parseGammaArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string' && val.length > 0) {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Lists all open, tradable prediction market instruments on predicted.gg (asset_class="prediction").
 */
export async function fetchOpenPredictionInstruments(apiUrl, apiKey) {
  const instruments = new Map();
  let cursor = '';
  do {
    const qs = `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page = await httpsJson(`${apiUrl}${qs}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      timeoutMs: 25_000,
    });
    for (const item of page.items ?? []) {
      if (item.asset_class === 'prediction' && item.tradable === true && item.close_only !== true) {
        instruments.set(String(item.symbol), {
          symbol: String(item.symbol),
          asset_class: 'prediction',
          venue: String(item.venue || item.symbol.split('.').pop() || ''),
          minQty: Number(item.min_qty) || 5,
          priceIncrement: Number(item.price_increment) || 0.001,
          qtyIncrement: Number(item.qty_increment) || 0.01,
          resolutionStatus: String(item.resolution_status || 'open'),
        });
      }
    }
    cursor = page.has_more ? String(page.next_cursor || '') : '';
  } while (cursor);
  return instruments;
}

/**
 * Resolves Polymarket token IDs and compact metadata in small 50-market pages to minimize peak V8 heap.
 */
export async function mapPolymarketUniverse(wantedSymbols, maxScan = 650) {
  const resolved = new Map();
  const targetSet = new Set([...wantedSymbols].filter((s) => s.endsWith('.POLYMARKET')));
  if (targetSet.size === 0) return resolved;

  const pageSize = 50;
  for (let offset = 0; offset < maxScan && resolved.size < targetSet.size; offset += pageSize) {
    const url = `${GAMMA_BASE}/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=${pageSize}&offset=${offset}`;
    const batch = await httpsJson(url, { timeoutMs: 18_000 });
    if (!Array.isArray(batch) || batch.length === 0) break;

    for (const m of batch) {
      const tokens = parseGammaArray(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const t0 = String(tokens[0]);
      const t1 = String(tokens[1]);
      const yesSym = toPredictedPolymarketSymbol(m.slug, 'YES', t0);
      const noSym = toPredictedPolymarketSymbol(m.slug, 'NO', t1);
      if (!targetSet.has(yesSym) && !targetSet.has(noSym)) continue;

      const endsAt = Date.parse(m.endDate || '');
      const volume24hr = Number(m.volume24hr) || 0;
      const question = String(m.question || '');

      if (targetSet.has(yesSym)) {
        resolved.set(yesSym, {
          symbol: yesSym,
          side: 'YES',
          token: t0,
          pairToken: t1,
          endsAt,
          volume24hr,
          cluster: classifyEventCluster(yesSym, question),
          barrier: parseCryptoBarrier(yesSym, question),
        });
      }
      if (targetSet.has(noSym)) {
        resolved.set(noSym, {
          symbol: noSym,
          side: 'NO',
          token: t1,
          pairToken: t0,
          endsAt,
          volume24hr,
          cluster: classifyEventCluster(noSym, question),
          barrier: parseCryptoBarrier(noSym, question),
        });
      }
    }
    if (batch.length < pageSize) break;
  }
  return resolved;
}

/**
 * Fetches Polymarket CLOB L2 books in small 50-token batches for minimal memory churn.
 */
export async function fetchPolymarketBooks(tokenIds) {
  const uniqueTokens = [...new Set(tokenIds.filter(Boolean))];
  const books = new Map();
  const chunkSize = 50;

  for (let i = 0; i < uniqueTokens.length; i += chunkSize) {
    const slice = uniqueTokens.slice(i, i + chunkSize);
    const docs = await httpsJson(`${CLOB_BASE}/books`, {
      method: 'POST',
      body: JSON.stringify(slice.map((t) => ({ token_id: t }))),
      timeoutMs: 15_000,
    });
    if (!Array.isArray(docs)) continue;

    for (const doc of docs) {
      let bestBid = -Infinity;
      let bestBidSize = 0;
      let bidDepthUsd = 0;
      for (const lvl of doc.bids ?? []) {
        const p = Number(lvl.price);
        const s = Number(lvl.size);
        if (!(p > 0) || !(s > 0)) continue;
        if (p > bestBid) {
          bestBid = p;
          bestBidSize = s;
        }
      }
      if (bestBid > 0) {
        for (const lvl of doc.bids ?? []) {
          const p = Number(lvl.price);
          const s = Number(lvl.size);
          if (p >= bestBid - 0.005) bidDepthUsd += p * s;
        }
      }

      let bestAsk = Infinity;
      let bestAskSize = 0;
      let askDepthUsd = 0;
      for (const lvl of doc.asks ?? []) {
        const p = Number(lvl.price);
        const s = Number(lvl.size);
        if (!(p > 0) || !(s > 0)) continue;
        if (p < bestAsk) {
          bestAsk = p;
          bestAskSize = s;
        }
      }
      if (Number.isFinite(bestAsk)) {
        for (const lvl of doc.asks ?? []) {
          const p = Number(lvl.price);
          const s = Number(lvl.size);
          if (p <= bestAsk + 0.005) askDepthUsd += p * s;
        }
      }

      if (bestBid > 0 && Number.isFinite(bestAsk) && bestAsk > bestBid && bestAsk < 1) {
        const denom = bestBidSize + bestAskSize;
        const microprice = denom > 0 ? (bestBid * bestAskSize + bestAsk * bestBidSize) / denom : 0.5 * (bestBid + bestAsk);
        books.set(String(doc.asset_id), {
          bid: bestBid,
          ask: bestAsk,
          mid: 0.5 * (bestBid + bestAsk),
          spread: bestAsk - bestBid,
          microprice,
          bestBidSize,
          bestAskSize,
          touchAskUsd: bestAsk * bestAskSize,
          touchBidUsd: bestBid * bestBidSize,
          bidDepthUsd,
          askDepthUsd,
        });
      }
    }
  }
  return books;
}

export async function fetchKalshiPublicQuotes(wantedKalshiSymbols = []) {
  const directQuotes = new Map();
  const macroHints = new Map();
  try {
    const data = await httpsJson(`${KALSHI_BASE}/markets?status=open&limit=60`, { timeoutMs: 8_000 });
    const wantedSet = new Set(wantedKalshiSymbols);
    for (const m of data.markets ?? []) {
      const ticker = String(m.ticker || '');
      if (!ticker) continue;
      const yesBid = Number(m.yes_bid_dollars ?? (Number(m.yes_bid) / 100));
      const yesAsk = Number(m.yes_ask_dollars ?? (Number(m.yes_ask) / 100));
      if (!(yesBid > 0) || !(yesAsk > yesBid) || yesAsk >= 1) continue;
      const noBid = Math.max(0.001, 1 - yesAsk);
      const noAsk = Math.min(0.999, 1 - yesBid);

      const yesSym = toPredictedKalshiSymbol(ticker, 'YES');
      const noSym = toPredictedKalshiSymbol(ticker, 'NO');
      if (wantedSet.has(yesSym)) {
        directQuotes.set(yesSym, { bid: yesBid, ask: yesAsk, mid: 0.5 * (yesBid + yesAsk), spread: yesAsk - yesBid, microprice: 0.5 * (yesBid + yesAsk), touchAskUsd: 1500, bidDepthUsd: 1500, askDepthUsd: 1500 });
      }
      if (wantedSet.has(noSym)) {
        directQuotes.set(noSym, { bid: noBid, ask: noAsk, mid: 0.5 * (noBid + noAsk), spread: noAsk - noBid, microprice: 0.5 * (noBid + noAsk), touchAskUsd: 1500, bidDepthUsd: 1500, askDepthUsd: 1500 });
      }

      const title = `${ticker} ${m.title || ''}`.toUpperCase();
      if (title.includes('FED') && title.includes('NO CHANGE')) {
        macroHints.set('FED_NO_CHANGE_NO', 0.5 * (noBid + noAsk));
      }
    }
  } catch {
    // Non-fatal cross-venue enrichment
  }
  return { directQuotes, macroHints };
}

export async function fetchCryptoSpotMap() {
  const spots = new Map();
  for (const asset of ['BTC', 'ETH']) {
    try {
      const doc = await httpsJson(`https://api.coinbase.com/v2/prices/${asset}-USD/spot`, { timeoutMs: 6_000 });
      const px = Number(doc?.data?.amount);
      if (px > 0) {
        spots.set(asset, px);
        continue;
      }
    } catch {
      // Fallback
    }
    try {
      const doc = await httpsJson(`https://api.binance.com/api/v3/ticker/price?symbol=${asset}USDT`, { timeoutMs: 6_000 });
      const px = Number(doc?.price);
      if (px > 0) spots.set(asset, px);
    } catch {
      // Ignore
    }
  }
  return spots;
}
