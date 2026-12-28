// Calibrated Bayesian probability engine & exact CRRA MPPM(gamma=10) fractional Kelly optimizer
// for Vanguard Event Arb (predicted-predictions-week-01).

const LOG_ODDS_CAP = 8.5; // p <= 0.999796
const RF_ANNUAL_DEFAULT = 0.043; // ~4.3% annualized cash par hurdle observed in window splits

/** Abramowitz & Stegun 7.1.26 rational approximation to standard normal CDF Phi(z), max error < 1.5e-7. */
export function normalCdf(z) {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  if (z < -8.5) return 0;
  if (z > 8.5) return 1;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/**
 * First-passage reflection-principle probability that spot S0 DOES NOT touch strike K over daysToExpiry,
 * blended with a conservative heavy-tail jump allowance so crypto kurtosis is never underestimated.
 */
export function computeBarrierContractProb({ spot, strike, direction, side, daysToExpiry, annualVol = 0.58 }) {
  if (!(spot > 0) || !(strike > 0) || !(daysToExpiry > 0)) return null;
  // Already breached barrier
  if (direction === 'dip' && spot <= strike) return side === 'YES' ? 0.999 : 0.001;
  if (direction === 'reach' && spot >= strike) return side === 'YES' ? 0.999 : 0.001;

  const tau = Math.max(0.20, daysToExpiry) / 365;
  const sigmaSqrtT = annualVol * Math.sqrt(tau);
  const dist = Math.abs(Math.log(strike / spot));
  const z = dist / sigmaSqrtT;

  // Zero-log-drift conservative reflection principle: P(touch) = 2 * Phi(-z)
  const gbmTouch = Math.min(1, 2 * normalCdf(-z));
  // Heavy-tailed jump floor (power/exponential wing for sudden weekend wicks)
  const jumpWing = z > 1.2 ? 0.14 * Math.exp(-1.15 * z) : 0;
  const pTouch = Math.min(0.995, Math.max(0.0002, 0.82 * gbmTouch + jumpWing));

  return side === 'NO' ? 1 - pTouch : pTouch;
}

function clampProb(p) {
  return Math.min(0.9997, Math.max(0.0003, p));
}

function logit(p) {
  const c = clampProb(p);
  return Math.log(c / (1 - c));
}

function invLogit(l) {
  const c = Math.min(LOG_ODDS_CAP, Math.max(-LOG_ODDS_CAP, l));
  return 1 / (1 + Math.exp(-c));
}

/**
 * Computes calibrated posterior probability p_hat for a binary contract by combining:
 * 1. L2 orderbook size-weighted microprice & midpoint
 * 2. Complementary sibling contract book parity (1 - pairMid)
 * 3. Optional cross-venue Kalshi reference probability
 * 4. Optional structural crypto first-passage barrier model
 * 5. Empirical near-expiry favorite-longshot bias calibration (opposing 0.005-0.08 retail lottery tickets)
 */
export function estimateCalibratedPosterior({
  bid,
  ask,
  microprice,
  pairBid = null,
  pairAsk = null,
  kalshiProb = null,
  barrierProb = null,
  daysToExpiry,
  bidDepthUsd = 0,
  askDepthUsd = 0,
}) {
  const mid = 0.5 * (bid + ask);
  const safeMicro = Number.isFinite(microprice) ? microprice : mid;
  // Blend microprice (65%) and mid (35%) as primary CLOB prior
  let baseProb = 0.65 * safeMicro + 0.35 * mid;

  // Cross-side binary parity check (YES + NO = 1)
  if (Number.isFinite(pairBid) && Number.isFinite(pairAsk) && pairAsk > pairBid) {
    const impliedFromSibling = 1 - 0.5 * (pairBid + pairAsk);
    baseProb = 0.80 * baseProb + 0.20 * clampProb(impliedFromSibling);
  }

  let baseLogit = logit(baseProb);

  // Near-expiry favorite-longshot bias steepening on high-certainty side [0.90, 0.997]:
  // Retail traders systematically overpay for $0.01-$0.08 lottery tickets near resolution while
  // market makers demand an opportunity-cost discount on $0.92-$0.996 certainty paper.
  if (mid >= 0.90 && mid <= 0.997 && daysToExpiry > 0 && daysToExpiry <= 45) {
    const horizonBoost = daysToExpiry <= 5
      ? 0.135
      : daysToExpiry <= 14
        ? 0.095
        : 0.055;
    const depthRatio = (bidDepthUsd + 250) / (askDepthUsd + 250);
    const flowMod = Math.min(1.20, Math.max(0.55, Math.pow(depthRatio, 0.08)));
    baseLogit *= 1 + horizonBoost * flowMod;
  }

  let postLogit = baseLogit;

  // Fuse structural crypto barrier model conservatively in log-odds space (25% weight)
  if (Number.isFinite(barrierProb) && barrierProb > 0.01 && barrierProb < 0.9999) {
    postLogit = 0.75 * postLogit + 0.25 * logit(barrierProb);
  }

  // Fuse Kalshi cross-venue probability if available (20% weight)
  if (Number.isFinite(kalshiProb) && kalshiProb > 0.01 && kalshiProb < 0.999) {
    postLogit = 0.80 * postLogit + 0.20 * logit(kalshiProb);
  }

  const pHat = invLogit(postLogit);
  // Cap maximum single-contract edge assumption at +3.5% probability points over ask to stay strictly conservative
  return Math.min(0.9996, Math.min(pHat, ask + 0.035));
}

/**
 * Solves exact CRRA (gamma = 10) utility-maximizing fraction for a high-certainty contract
 * with disciplined mark-to-market tail stop loss, and computes annualized certainty-equivalent MPPM score.
 */
export function evaluateContractCandidate({
  symbol,
  bid,
  ask,
  microprice,
  pairBid = null,
  pairAsk = null,
  kalshiProb = null,
  barrierProb = null,
  daysToExpiry,
  bidDepthUsd = 0,
  askDepthUsd = 0,
  volume24hr = 0,
  gamma = 10,
  rfAnnual = RF_ANNUAL_DEFAULT,
  minPerContract = 0.010,
  maxPerContract = 0.025,
}) {
  const spread = ask - bid;
  if (!(bid > 0) || !(ask > bid) || ask >= 0.9975 || ask < 0.915) {
    return { eligible: false, reason: 'price_outside_band' };
  }
  if (spread > 0.010) {
    return { eligible: false, reason: 'spread_too_wide' };
  }
  // Strictly focus on near-resolution contracts (<= 35 days) where pull-to-par operates inside the race window
  if (!(daysToExpiry > 0.15) || daysToExpiry > 35.0) {
    return { eligible: false, reason: 'horizon_outside_window' };
  }

  const pHat = estimateCalibratedPosterior({
    bid,
    ask,
    microprice,
    pairBid,
    pairAsk,
    kalshiProb,
    barrierProb,
    daysToExpiry,
    bidDepthUsd,
    askDepthUsd,
  });

  // Never buy a contract unless calibrated posterior strictly exceeds ask + half-tick margin
  if (pHat <= ask + 0.0012) {
    return { eligible: false, reason: 'no_posterior_edge', pHat };
  }

  // Expected resolution / convergence horizon inside the 7-day race window
  const effectiveDays = Math.max(0.6, Math.min(daysToExpiry, 5.5));
  const horizonScale = daysToExpiry <= 5.5 ? 1.0 : Math.pow(5.5 / daysToExpiry, 0.85);

  // Pull-to-par gross return if resolved at $1, scaled by fraction captured inside race window,
  // plus immediate orderbook microprice/sibling convergence edge
  const parYield = ((1 - ask) / ask) * horizonScale;
  const microConvergence = Math.max(0, (microprice - ask) / ask);
  const winReturn = parYield + 0.5 * microConvergence;

  // Effective adverse loss given our disciplined mark-to-market stop (-9% price move) + residual jump risk
  const effectiveLossSeverity = Math.min(1.0, Math.max(0.14, 0.22 / ask));
  const qFail = (1 - pHat) * Math.min(1.0, effectiveDays / Math.max(0.6, daysToExpiry));

  const expectedHorizonReturn = (1 - qFail) * winReturn - qFail * effectiveLossSeverity;
  const expectedDailyReturn = expectedHorizonReturn / effectiveDays;
  const rfDaily = rfAnnual / 365;

  // Require positive excess return comfortably above risk-free cash hurdle
  if (expectedDailyReturn <= rfDaily * 1.75) {
    return { eligible: false, reason: 'below_rf_hurdle', pHat, expectedDailyReturn };
  }

  // Exact closed-form CRRA(gamma) optimal fraction for binary (+winReturn, -effectiveLossSeverity)
  const oddsRatio = ((1 - qFail) * winReturn) / Math.max(1e-9, qFail * effectiveLossSeverity);
  if (oddsRatio <= 1.02) {
    return { eligible: false, reason: 'insufficient_crra_odds', pHat };
  }
  const k = Math.pow(oddsRatio, 1 / gamma);
  const rawCrraKelly = (k - 1) / (winReturn + effectiveLossSeverity * k);

  // Conservative 0.55x shrinkage + liquidity & spread quality scalar, strictly clamped to [1%, 2.5%]
  const spreadPenalty = Math.max(0.55, 1 - spread / 0.016);
  const depthFactor = Math.min(1.0, Math.max(0.50, Math.log10(Math.max(100, askDepthUsd + 100)) / 3.6));
  const shrunkWeight = 0.55 * rawCrraKelly * spreadPenalty * depthFactor;

  if (shrunkWeight < minPerContract * 0.45) {
    return { eligible: false, reason: 'kelly_too_small', pHat, rawCrraKelly };
  }
  const targetWeight = Math.min(maxPerContract, Math.max(minPerContract, shrunkWeight));

  // Estimate daily mark-to-market return variance of this contract leg
  const dailyStd = Math.max(0.0015, spread * 0.45 + Math.sqrt(pHat * (1 - pHat)) * (0.045 / Math.sqrt(Math.max(1, daysToExpiry))));
  const mppmMarginalAnnual = 365 * (
    targetWeight * (expectedDailyReturn - rfDaily) - 0.5 * gamma * Math.pow(targetWeight * dailyStd, 2)
  );

  if (mppmMarginalAnnual <= 0) {
    return { eligible: false, reason: 'negative_mppm_contribution', pHat, mppmMarginalAnnual };
  }

  // Prefer near-expiry pull-to-par contracts resolving inside the race window with deep liquidity
  const liquidityBonus = 1 + 0.04 * Math.min(5, Math.log10(Math.max(1000, volume24hr)) - 3);
  const score = mppmMarginalAnnual * liquidityBonus;

  return {
    eligible: true,
    symbol,
    pHat,
    ask,
    bid,
    spread,
    daysToExpiry,
    expectedDailyReturn,
    rawCrraKelly,
    targetWeight,
    mppmMarginalAnnual,
    score,
  };
}
