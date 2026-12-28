// Vanguard Event Arb live execution daemon for predicted-predictions-week-01.
// Optimizes annualized MPPM(gamma=10) via calibrated Bayesian near-expiry pull-to-par
// and spread convergence across uncorrelated prediction markets (<30 MiB RSS).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  fetchCryptoSpotMap,
  fetchKalshiPublicQuotes,
  fetchOpenPredictionInstruments,
  fetchPolymarketBooks,
  httpsJson,
  mapPolymarketUniverse,
} from './src/feeds.mjs';
import { computeBarrierContractProb, evaluateContractCandidate } from './src/model.mjs';
import {
  buildPortfolioActions,
  DEFAULT_RISK_CONFIG,
  formatDecimal,
  isProtectedNonRaceOrder,
  roundDownToStep,
} from './src/portfolio.mjs';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'prediction';
const TIME_IN_FORCE = 'gtc';
const UNIVERSE_TTL_MS = 12 * 60_000;
const KALSHI_TTL_MS = 10 * 60_000;
const SPOT_TTL_MS = 3 * 60_000;

function requireEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function predictedApi(baseUrl, apiKey, path, init = {}) {
  return httpsJson(`${baseUrl}${path}`, {
    method: init.method || 'GET',
    body: init.body || null,
    timeoutMs: 25_000,
    headers: {
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

function loadPersistedState(statePath) {
  const fallbackSeq = Math.floor(Date.now() / 1000);
  if (!statePath || !existsSync(statePath)) {
    return { seq: fallbackSeq, fillsLogged: 0 };
  }
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    return {
      seq: Math.max(fallbackSeq, Number(raw.seq) || 0),
      fillsLogged: Number(raw.fillsLogged) || 0,
    };
  } catch {
    return { seq: fallbackSeq, fillsLogged: 0 };
  }
}

function savePersistedState(statePath, state) {
  if (!statePath) return;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(
      statePath,
      `${JSON.stringify({
        seq: state.seq,
        fillsLogged: state.fillsLogged,
        updatedAt: new Date().toISOString(),
      }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    // Non-fatal state write error
  }
}

export function nextOrderTag(state) {
  state.seq += 1;
  return `mf1.${state.commit8}.${state.seq}`;
}

async function cancelStalePredictionOrders(state) {
  try {
    const openOrders = await predictedApi(state.baseUrl, state.apiKey, '/v1/orders?status=open&limit=100');
    for (const ord of openOrders.items ?? []) {
      if (isProtectedNonRaceOrder(ord)) continue;
      const acceptedAt = Date.parse(ord.accepted_at || '');
      if (Number.isFinite(acceptedAt) && Date.now() - acceptedAt < 45_000) continue;
      if (state.dryRun) continue;
      try {
        await predictedApi(state.baseUrl, state.apiKey, `/v1/orders/${encodeURIComponent(ord.id)}`, {
          method: 'DELETE',
        });
        console.log(`[${new Date().toISOString()}] cancelled stale prediction order ${ord.id} (${ord.symbol})`);
      } catch {
        // Already filled or cancelled
      }
    }
  } catch {
    // Open-orders query is optional hygiene
  }
}

async function refreshUniverseIfNeeded(state) {
  const now = Date.now();
  if (state.instruments.size > 0 && now < state.nextUniverseSync) return;

  const instruments = await fetchOpenPredictionInstruments(state.baseUrl, state.apiKey);
  const polyMeta = await mapPolymarketUniverse(instruments.keys());

  state.instruments = instruments;
  state.metadataBySymbol = polyMeta;
  state.nextUniverseSync = now + UNIVERSE_TTL_MS;

  const rssMiB = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  console.log(
    `[${new Date().toISOString()}] synced ${instruments.size} open prediction instruments (${polyMeta.size} Polymarket mapped, rss=${rssMiB} MiB)`,
  );
}

async function runCycle(state) {
  await cancelStalePredictionOrders(state);

  const [account, posPayload] = await Promise.all([
    predictedApi(state.baseUrl, state.apiKey, '/v1/account'),
    predictedApi(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);

  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  const positions = new Map();
  for (const p of posPayload.items ?? []) {
    const qty = Number(p.qty ?? 0);
    if (qty > 0) {
      positions.set(String(p.symbol), {
        qty,
        qtyText: String(p.qty),
        avgEntryPrice: Number(p.avg_entry_price ?? p.entry_price ?? 0),
      });
    }
  }

  await refreshUniverseIfNeeded(state);

  const now = Date.now();
  if (now >= state.nextSpotSync) {
    state.spotPrices = await fetchCryptoSpotMap();
    state.nextSpotSync = now + SPOT_TTL_MS;
  }

  const kalshiSymbols = [...state.instruments.keys()].filter((s) => s.endsWith('.KALSHI'));
  if (now >= state.nextKalshiSync) {
    state.kalshiData = await fetchKalshiPublicQuotes(kalshiSymbols);
    state.nextKalshiSync = now + KALSHI_TTL_MS;
  }

  // Filter universe to tradeSymbolSet if explicitly provided via TRADE_SYMBOLS
  const activeSymbols = state.tradeSymbolSet.size > 0
    ? [...state.instruments.keys()].filter((s) => state.tradeSymbolSet.has(s) || positions.has(s))
    : [...state.instruments.keys()];

  const neededTokens = [];
  for (const sym of activeSymbols) {
    const meta = state.metadataBySymbol.get(sym);
    if (meta) {
      neededTokens.push(meta.token);
      if (meta.pairToken) neededTokens.push(meta.pairToken);
    }
  }

  const rawBooksByToken = await fetchPolymarketBooks(neededTokens);
  const booksBySymbol = new Map();
  for (const sym of activeSymbols) {
    const meta = state.metadataBySymbol.get(sym);
    if (meta && rawBooksByToken.has(meta.token)) {
      booksBySymbol.set(sym, rawBooksByToken.get(meta.token));
    } else if (state.kalshiData.directQuotes.has(sym)) {
      booksBySymbol.set(sym, state.kalshiData.directQuotes.get(sym));
    }
  }

  const evaluated = [];
  for (const sym of activeSymbols) {
    const book = booksBySymbol.get(sym);
    if (!book) continue;
    const meta = state.metadataBySymbol.get(sym);
    const daysToExpiry = meta?.endsAt ? (meta.endsAt - now) / 86_400_000 : 7.0;
    const pairBook = meta?.pairToken ? rawBooksByToken.get(meta.pairToken) : null;

    let barrierProb = null;
    if (meta?.barrier) {
      const spot = state.spotPrices.get(meta.barrier.asset);
      if (spot > 0) {
        barrierProb = computeBarrierContractProb({
          spot,
          strike: meta.barrier.strike,
          direction: meta.barrier.direction,
          side: meta.barrier.side,
          daysToExpiry,
          annualVol: meta.barrier.asset === 'BTC' ? 0.58 : 0.85,
        });
      }
    }

    let kalshiProb = null;
    if (sym.includes('NO_CHANGE_IN_FED_INTEREST') && sym.endsWith('_NO.POLYMARKET')) {
      kalshiProb = state.kalshiData.macroHints.get('FED_NO_CHANGE_NO') ?? null;
    }

    const res = evaluateContractCandidate({
      symbol: sym,
      bid: book.bid,
      ask: book.ask,
      microprice: book.microprice,
      pairBid: pairBook?.bid ?? null,
      pairAsk: pairBook?.ask ?? null,
      kalshiProb,
      barrierProb,
      daysToExpiry,
      bidDepthUsd: book.bidDepthUsd ?? 0,
      askDepthUsd: book.askDepthUsd ?? 0,
      volume24hr: meta?.volume24hr ?? 0,
      minPerContract: state.riskConfig.minPerContractFrac,
      maxPerContract: state.riskConfig.maxPerContractFrac,
    });
    if (res.eligible) evaluated.push(res);
  }

  const actions = buildPortfolioActions({
    equity,
    positions,
    evaluatedCandidates: evaluated,
    instruments: state.instruments,
    metadataBySymbol: state.metadataBySymbol,
    booksBySymbol,
    config: state.riskConfig,
  });

  const rssMiB = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  console.log(
    `[${new Date().toISOString()}] cycle summary: equity=$${equity.toFixed(2)} held=${positions.size} eligible=${evaluated.length} actions=${actions.length} rss=${rssMiB}MiB`,
  );

  for (const act of actions) {
    const clientOrderId = nextOrderTag(state);
    savePersistedState(state.statePath, state);

    const orderBody = act.side === 'buy'
      ? (act.useMarket
        ? {
            client_order_id: clientOrderId,
            symbol: act.symbol,
            asset_class: ASSET_CLASS,
            side: 'buy',
            type: 'market',
            notional: act.notionalText,
            time_in_force: TIME_IN_FORCE,
          }
        : {
            client_order_id: clientOrderId,
            symbol: act.symbol,
            asset_class: ASSET_CLASS,
            side: 'buy',
            type: 'limit',
            qty: act.qtyText,
            limit_price: act.limitPriceText,
            time_in_force: TIME_IN_FORCE,
          })
      : (act.useMarket
        ? {
            client_order_id: clientOrderId,
            symbol: act.symbol,
            asset_class: ASSET_CLASS,
            side: 'sell',
            type: 'market',
            qty: act.qtyText,
            time_in_force: TIME_IN_FORCE,
          }
        : {
            client_order_id: clientOrderId,
            symbol: act.symbol,
            asset_class: ASSET_CLASS,
            side: 'sell',
            type: 'limit',
            qty: act.qtyText,
            limit_price: act.limitPriceText,
            time_in_force: TIME_IN_FORCE,
          });

    if (state.dryRun) {
      console.log(`[DRY_RUN] ${act.kind} ${JSON.stringify(orderBody)} pHat=${act.pHat?.toFixed(4) ?? 'n/a'}`);
      continue;
    }

    try {
      const accepted = await predictedApi(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderBody),
      });
      const ord = accepted.order ?? {};
      if (Number(ord.filled_qty ?? 0) > 0 || ord.status === 'filled') {
        state.fillsLogged += 1;
      }
      savePersistedState(state.statePath, state);
      console.log(
        `[${new Date().toISOString()}] ${act.kind} ${orderBody.side} ${act.symbol} type=${orderBody.type} id=${clientOrderId} order=${accepted.receipt?.order_id ?? ord.id ?? ''} status=${ord.status ?? 'accepted'} filled=${ord.filled_qty ?? '0'}`,
      );
    } catch (err) {
      // If a limit buy exceeded predicted.gg's 1-minute volume_cap, resize to 90% of details.max_qty and retry once
      if (err.status === 422 && orderBody.type === 'limit' && orderBody.side === 'buy' && err.bodyText) {
        try {
          const parsedErr = JSON.parse(err.bodyText);
          const maxQty = Number(parsedErr?.details?.max_qty ?? 0);
          const inst = state.instruments.get(act.symbol);
          const retryQty = roundDownToStep(maxQty * 0.90, inst?.qtyIncrement || 0.01);
          if (retryQty >= (inst?.minQty || 5)) {
            const retryTag = nextOrderTag(state);
            savePersistedState(state.statePath, state);
            const retryBody = { ...orderBody, client_order_id: retryTag, qty: formatDecimal(retryQty, 2) };
            const retryAcc = await predictedApi(state.baseUrl, state.apiKey, '/v1/orders', {
              method: 'POST',
              body: JSON.stringify(retryBody),
            });
            console.log(
              `[${new Date().toISOString()}] ${act.kind} resized buy ${act.symbol} qty=${retryBody.qty} id=${retryTag} status=${retryAcc.order?.status ?? 'accepted'}`,
            );
            continue;
          }
        } catch {
          // Fall through to standard error log
        }
      }
      console.error(`[${new Date().toISOString()}] order refused on ${act.symbol} (${clientOrderId}): ${err.message}`);
    }
  }
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requireEnv(['CT_API_KEY']);
  const commit8 = requireEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error(`RACE_COMMIT8 must be 8 hex chars; received "${commit8}"`);
  }

  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC) || 75);
  const maxExposure = Math.min(0.18, Math.max(0.05, Number(process.env.MAX_TOTAL_EXPOSURE) || DEFAULT_RISK_CONFIG.maxTotalExposureFrac));
  const maxPerContract = Math.min(0.03, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC) || DEFAULT_RISK_CONFIG.maxPerContractFrac));
  const statePath = resolve(process.env.STATE_FILE?.trim() || '.state.json');
  const persisted = loadPersistedState(statePath);

  const tradeSymbolSet = new Set(
    (process.env.TRADE_SYMBOLS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const state = {
    baseUrl,
    apiKey,
    commit8,
    pollSec,
    statePath,
    seq: persisted.seq,
    fillsLogged: persisted.fillsLogged,
    dryRun: process.env.DRY_RUN === '1',
    runOnce: process.env.ONCE === '1',
    tradeSymbolSet,
    riskConfig: {
      ...DEFAULT_RISK_CONFIG,
      maxTotalExposureFrac: maxExposure,
      maxPerContractFrac: maxPerContract,
    },
    instruments: new Map(),
    metadataBySymbol: new Map(),
    spotPrices: new Map(),
    kalshiData: { directQuotes: new Map(), macroHints: new Map() },
    nextUniverseSync: 0,
    nextSpotSync: 0,
    nextKalshiSync: 0,
    stopping: false,
  };

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      console.log(`[${new Date().toISOString()}] received ${sig}, shutting down cleanly...`);
      state.stopping = true;
    });
  }

  console.log(
    `Starting Vanguard Event Arb (commit8=${commit8}, maxExposure=${maxExposure}, maxLeg=${maxPerContract}, poll=${pollSec}s, dryRun=${state.dryRun})`,
  );

  while (!state.stopping) {
    try {
      await runCycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (state.runOnce || state.stopping) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
