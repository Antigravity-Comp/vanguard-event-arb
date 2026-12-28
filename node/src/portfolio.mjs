// Portfolio construction, risk limits, two-tranche entry laddering, and exit discipline
// for Vanguard Event Arb (predicted-predictions-week-01).

export const DEFAULT_RISK_CONFIG = Object.freeze({
  maxTotalExposureFrac: 0.18,   // <= 18% total portfolio capital deployed; >= 82% cash reserve
  minPerContractFrac: 0.010,    // >= 1.0% Kelly floor per active leg
  maxPerContractFrac: 0.024,    // <= 2.4% Kelly ceiling per active leg (strictly within 1%-3%)
  maxClusterFrac: 0.042,        // <= 4.2% total exposure to any single semantic event cluster
  maxContractsPerCluster: 2,    // <= 2 contracts in the same geopolitical/macro/crypto cluster
  maxActivePositions: 14,       // 10-14 uncorrelated pull-to-par positions
  firstTrancheShare: 0.58,      // Ladder entry: 58% initial tranche, 42% follow-on confirmation tranche
  minOrderNotionalUsd: 65,      // Avoid dust orders while comfortably clearing min_qty=5
  maxTouchShare: 0.75,          // Respect visible top-of-book ask size so limit orders pass volume_cap
  parHarvestBid: 0.998,         // Harvest early at $0.998 when > 2.5 days remain (yield < rf)
  adverseStopDrop: 0.085,       // Exit if mid drops 8.5c below average entry
  adverseHardFloor: 0.815,      // Hard probability floor to prevent binary ruin splits
});

export function roundDownToStep(value, step) {
  const s = step > 0 ? step : 0.01;
  const inv = Math.round(1 / s);
  if (inv > 0 && Math.abs(1 / inv - s) < 1e-12) {
    return Math.floor(value * inv + 1e-9) / inv;
  }
  return Math.floor(value / s + 1e-9) * s;
}

export function roundPriceToTick(price, tick, mode = 'nearest') {
  const t = tick > 0 ? tick : 0.001;
  const decimals = Math.max(0, Math.ceil(-Math.log10(t) - 1e-9));
  const scaled = price / t;
  const rounded = mode === 'up'
    ? Math.ceil(scaled - 1e-9) * t
    : mode === 'down'
      ? Math.floor(scaled + 1e-9) * t
      : Math.round(scaled) * t;
  return Number(Math.min(1 - t, Math.max(t, rounded)).toFixed(decimals));
}

export function formatDecimal(num, maxDecimals = 4) {
  return Number(num.toFixed(maxDecimals)).toString();
}

export function isProtectedNonRaceOrder(order) {
  if (!order || typeof order !== 'object') return true;
  const cid = String(order.client_order_id || '');
  if (cid.startsWith('mf1:')) return true; // Bind receipt order: NEVER cancel or modify
  if (order.asset_class && order.asset_class !== 'prediction') return true;
  return false;
}

/**
 * Builds deterministic exit and entry actions under strict MPPM(gamma=10) exposure caps.
 */
export function buildPortfolioActions({
  equity,
  positions,
  evaluatedCandidates,
  instruments,
  metadataBySymbol,
  booksBySymbol,
  config = DEFAULT_RISK_CONFIG,
}) {
  const actions = [];
  if (!(equity > 0)) return actions;

  const candidateMap = new Map(evaluatedCandidates.filter((c) => c.eligible).map((c) => [c.symbol, c]));
  const clusterExposureUsd = new Map();
  const clusterCounts = new Map();
  let keptExposureUsd = 0;
  let activePositionCount = 0;

  // Pass 1: Evaluate existing prediction positions for stop-loss or par-harvest exits
  for (const [symbol, pos] of positions.entries()) {
    if (!(pos.qty > 0)) continue;
    const inst = instruments.get(symbol);
    // Never touch anything outside prediction asset class
    if (inst && inst.asset_class && inst.asset_class !== 'prediction') continue;
    if (!symbol.endsWith('.POLYMARKET') && !symbol.endsWith('.KALSHI')) continue;

    const book = booksBySymbol.get(symbol);
    const meta = metadataBySymbol.get(symbol);
    const cluster = meta?.cluster || 'unknown';
    const markPrice = book?.mid ?? pos.avgEntryPrice ?? 0.96;
    const marketValue = pos.qty * markPrice;

    const daysLeft = meta?.endsAt ? (meta.endsAt - Date.now()) / 86_400_000 : 5;
    const entryRef = pos.avgEntryPrice > 0 ? pos.avgEntryPrice : markPrice;

    let exitReason = null;
    if (book) {
      if (book.mid <= config.adverseHardFloor || entryRef - book.mid >= config.adverseStopDrop) {
        exitReason = 'adverse_stop';
      } else if (book.bid >= config.parHarvestBid && daysLeft > 2.5) {
        exitReason = 'par_harvest';
      }
    }

    if (exitReason && book && (!inst || inst.tradable !== false)) {
      const limitPx = roundPriceToTick(book.bid, inst?.priceIncrement || 0.001, 'down');
      actions.push({
        kind: 'exit',
        reason: exitReason,
        symbol,
        side: 'sell',
        qtyText: pos.qtyText,
        limitPriceText: formatDecimal(limitPx, 4),
        useMarket: book.spread <= 0.004,
      });
      continue;
    }

    keptExposureUsd += marketValue;
    activePositionCount += 1;
    clusterExposureUsd.set(cluster, (clusterExposureUsd.get(cluster) || 0) + marketValue);
    clusterCounts.set(cluster, (clusterCounts.get(cluster) || 0) + 1);
  }

  // Pass 2: Rank eligible pull-to-par candidates by MPPM(gamma=10) score descending
  const ranked = [...candidateMap.values()].sort((a, b) => b.score - a.score);
  const maxTotalUsd = equity * config.maxTotalExposureFrac;
  const maxClusterUsd = equity * config.maxClusterFrac;

  for (const cand of ranked) {
    if (keptExposureUsd >= maxTotalUsd - config.minOrderNotionalUsd) break;

    const symbol = cand.symbol;
    const inst = instruments.get(symbol);
    if (!inst || inst.resolutionStatus !== 'open') continue;

    const book = booksBySymbol.get(symbol);
    if (!book) continue;

    const meta = metadataBySymbol.get(symbol);
    const cluster = meta?.cluster || 'unknown';
    const existing = positions.get(symbol);
    const currentQty = existing?.qty || 0;
    const currentUsd = currentQty * book.mid;

    const isNewPosition = currentQty <= 0;
    if (isNewPosition && activePositionCount >= config.maxActivePositions) continue;

    const usedClusterCount = clusterCounts.get(cluster) || 0;
    if (isNewPosition && usedClusterCount >= config.maxContractsPerCluster) continue;

    const usedClusterUsd = clusterExposureUsd.get(cluster) || 0;
    const clusterRoomUsd = Math.max(0, maxClusterUsd - usedClusterUsd);
    const totalRoomUsd = Math.max(0, maxTotalUsd - keptExposureUsd);

    const fullTargetUsd = Math.min(
      equity * Math.min(config.maxPerContractFrac, cand.targetWeight),
      currentUsd + clusterRoomUsd,
      currentUsd + totalRoomUsd,
    );

    // Two-tranche entry laddering: 62% on initial open, 38% top-up on subsequent cycle
    const desiredStageUsd = isNewPosition
      ? fullTargetUsd * config.firstTrancheShare
      : fullTargetUsd;

    let deltaUsd = desiredStageUsd - currentUsd;
    if (deltaUsd < config.minOrderNotionalUsd) continue;

    // Respect visible top-of-book ask liquidity so we never hit 422 volume_cap or slip deeper levels
    if (book.touchAskUsd > 0) {
      const safeTouchUsd = Math.max(config.minOrderNotionalUsd, book.touchAskUsd * config.maxTouchShare);
      deltaUsd = Math.min(deltaUsd, safeTouchUsd);
    }
    deltaUsd = Math.min(deltaUsd, clusterRoomUsd, totalRoomUsd);
    if (deltaUsd < config.minOrderNotionalUsd) continue;

    const limitPx = roundPriceToTick(book.ask, inst.priceIncrement, 'up');
    const rawQty = deltaUsd / limitPx;
    const qty = roundDownToStep(rawQty, inst.qtyIncrement);
    if (qty < inst.minQty) continue;

    const committedUsd = qty * limitPx;
    actions.push({
      kind: isNewPosition ? 'entry_tranche_1' : 'entry_tranche_2',
      reason: 'mppm_pull_to_par',
      symbol,
      cluster,
      side: 'buy',
      qty,
      qtyText: formatDecimal(qty, 2),
      notionalText: committedUsd.toFixed(2),
      limitPriceText: formatDecimal(limitPx, 4),
      useMarket: book.spread <= 0.002,
      score: cand.score,
      pHat: cand.pHat,
    });

    keptExposureUsd += committedUsd;
    clusterExposureUsd.set(cluster, usedClusterUsd + committedUsd);
    if (isNewPosition) {
      activePositionCount += 1;
      clusterCounts.set(cluster, usedClusterCount + 1);
    }
  }

  return actions;
}
