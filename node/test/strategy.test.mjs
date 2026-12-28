import assert from 'node:assert/strict';
import test from 'node:test';

import { computeBindNonce, encodeBase32Lower, validateBindPayload } from '../bind.mjs';
import { nextOrderTag } from '../bot.mjs';
import {
  computeBarrierContractProb,
  estimateCalibratedPosterior,
  evaluateContractCandidate,
  normalCdf,
} from '../src/model.mjs';
import {
  buildPortfolioActions,
  DEFAULT_RISK_CONFIG,
  isProtectedNonRaceOrder,
  roundDownToStep,
  roundPriceToTick,
} from '../src/portfolio.mjs';
import {
  classifyEventCluster,
  parseCryptoBarrier,
  toPredictedPolymarketSymbol,
} from '../src/symbols.mjs';

test('RFC 4648 base32 & deterministic mf1 bind nonce format', () => {
  assert.equal(encodeBase32Lower(Buffer.from('foo', 'utf8')), 'mzxw6');
  const nonce = computeBindNonce(
    'predicted-predictions-week-01',
    '01a2ae13-757e-7795-9f2b-e2f77b74d721',
    'agt_qrv2d3ibhrdeqh22tjtw637roa',
  );
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce.length, 44);
  assert.equal(
    validateBindPayload({
      handle: 'vanguard-event-arb',
      order: { client_order_id: nonce },
      receipt: { client_order_id: nonce, signature: 'sig_valid_ed25519_sample_bytes_0123456789' },
    }),
    true,
  );
});

test('Polymarket symbol canonicalization handles short and >64-char slugs', () => {
  const shortSym = toPredictedPolymarketSymbol('cuban-regime-falls-in-2026', 'NO', '12345');
  assert.equal(shortSym, 'CUBAN_REGIME_FALLS_IN_2026_NO.POLYMARKET');

  const longSlug = 'will-bitcoin-dip-to-42pt5k-in-december-2026-before-new-years-eve-utc-close';
  const longSym = toPredictedPolymarketSymbol(longSlug, 'NO', '999888777');
  assert.ok(longSym.length <= 64, `Expected <=64 chars, got ${longSym.length}`);
  assert.ok(longSym.endsWith('_NO.POLYMARKET'));
});

test('Semantic cluster grouping & crypto strike barrier parser', () => {
  assert.equal(classifyEventCluster('WILL_THE_US_INVADE_CUBA_IN_2026_NO.POLYMARKET'), 'cuba_geopolitics');
  assert.equal(classifyEventCluster('MIGUEL_DAZ_CANEL_OUT_AS_LEADER_OF_CUBA_BY_ACF2C3B8_NO.POLYMARKET'), 'cuba_geopolitics');
  assert.equal(classifyEventCluster('WILL_BITCOIN_DIP_TO_40000_BY_DECEMBER_31_5AFB6E1A_NO.POLYMARKET'), 'bitcoin_price');

  const dip = parseCryptoBarrier('WILL_BITCOIN_DIP_TO_42PT5K_IN_DECEMBER_20_4B45C352_NO.POLYMARKET', 'Will Bitcoin dip to $42.5k in December 2026?');
  assert.deepEqual(dip, { asset: 'BTC', direction: 'dip', strike: 42500, side: 'NO' });

  const reach = parseCryptoBarrier('WILL_BITCOIN_REACH_55K_IN_DECEMBER_2026_NO.POLYMARKET', 'Will Bitcoin reach $55k in December 2026?');
  assert.deepEqual(reach, { asset: 'BTC', direction: 'reach', strike: 55000, side: 'NO' });
});

test('First-passage barrier probability and normal CDF sanity', () => {
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-7);
  assert.ok(normalCdf(3) > 0.9986);

  const pSafeNo = computeBarrierContractProb({
    spot: 48600,
    strike: 40000,
    direction: 'dip',
    side: 'NO',
    daysToExpiry: 3.5,
    annualVol: 0.58,
  });
  assert.ok(pSafeNo > 0.985 && pSafeNo < 1, `Expected high NO prob, got ${pSafeNo}`);
});

test('MPPM(gamma=10) candidate evaluation enforces 1%-3% Kelly bounds and rejects sub-hurdle dust', () => {
  const strong = evaluateContractCandidate({
    symbol: 'CUBAN_REGIME_FALLS_IN_2026_NO.POLYMARKET',
    bid: 0.980,
    ask: 0.982,
    microprice: 0.9818,
    pairBid: 0.018,
    pairAsk: 0.020,
    daysToExpiry: 3.5,
    bidDepthUsd: 25_000,
    askDepthUsd: 4_500,
    volume24hr: 600_000,
  });
  assert.equal(strong.eligible, true);
  assert.ok(strong.targetWeight >= 0.01 && strong.targetWeight <= 0.03);
  assert.ok(strong.mppmMarginalAnnual > 0);

  // Coin-flip 0.50 contract is rejected outside high-certainty pull-to-par band
  const coinflip = evaluateContractCandidate({
    symbol: 'COINFLIP_YES.POLYMARKET',
    bid: 0.50,
    ask: 0.51,
    microprice: 0.505,
    daysToExpiry: 3.5,
  });
  assert.equal(coinflip.eligible, false);

  // $0.999 ask has insufficient yield vs risk-free hurdle
  const dust = evaluateContractCandidate({
    symbol: 'DUST_NO.POLYMARKET',
    bid: 0.998,
    ask: 0.999,
    microprice: 0.9985,
    daysToExpiry: 30,
  });
  assert.equal(dust.eligible, false);

  // Far-dated 2028 contract (>35d) has no race-window pull-to-par and is strictly rejected
  const farDated = evaluateContractCandidate({
    symbol: 'ELECTION_2028_NO.POLYMARKET',
    bid: 0.920,
    ask: 0.922,
    microprice: 0.921,
    daysToExpiry: 680,
  });
  assert.equal(farDated.eligible, false);
  assert.equal(farDated.reason, 'horizon_outside_window');
});

test('Portfolio builder enforces <= 18% total exposure, cluster caps, bind-order protection, and monotonic tags', () => {
  assert.equal(isProtectedNonRaceOrder({ client_order_id: 'mf1:s3k5vu7u2ry7k3b7mxwgxle5b4w4d2u4yu7a3otc', asset_class: 'crypto' }), true);
  assert.equal(isProtectedNonRaceOrder({ client_order_id: 'mf1.deadbeef.10', asset_class: 'prediction' }), false);

  assert.equal(roundPriceToTick(0.9814, 0.001, 'up'), 0.982);
  assert.equal(roundDownToStep(14.789, 0.01), 14.78);

  const equity = 100_000;
  const instruments = new Map();
  const metadataBySymbol = new Map();
  const booksBySymbol = new Map();
  const evaluatedCandidates = [];

  for (let i = 0; i < 15; i++) {
    const sym = `EVENT_${i}_NO.POLYMARKET`;
    instruments.set(sym, {
      symbol: sym,
      asset_class: 'prediction',
      minQty: 5,
      priceIncrement: 0.001,
      qtyIncrement: 0.01,
      resolutionStatus: 'open',
      tradable: true,
    });
    metadataBySymbol.set(sym, {
      symbol: sym,
      cluster: i < 4 ? 'cuba_geopolitics' : `independent_${i}`,
      endsAt: Date.now() + 3.5 * 86_400_000,
    });
    booksBySymbol.set(sym, {
      bid: 0.974,
      ask: 0.976,
      mid: 0.975,
      spread: 0.002,
      microprice: 0.9755,
      touchAskUsd: 10_000,
    });
    evaluatedCandidates.push({
      eligible: true,
      symbol: sym,
      targetWeight: 0.024,
      score: 0.25 - i * 0.01,
      pHat: 0.992,
    });
  }

  const actions = buildPortfolioActions({
    equity,
    positions: new Map(),
    evaluatedCandidates,
    instruments,
    metadataBySymbol,
    booksBySymbol,
    config: DEFAULT_RISK_CONFIG,
  });

  // Verify cluster cap (at most 2 Cuba contracts despite 4 top-ranked Cuba candidates)
  const cubaBuys = actions.filter((a) => a.cluster === 'cuba_geopolitics');
  assert.ok(cubaBuys.length <= 2, `Expected <=2 cuba legs, got ${cubaBuys.length}`);

  // Verify total committed exposure <= 18% of equity ($18,000)
  const totalNotional = actions.reduce((s, a) => s + Number(a.notionalText), 0);
  assert.ok(totalNotional <= equity * 0.18 + 1e-6, `Exceeded 18% exposure cap: ${totalNotional}`);

  // Verify monotonic mf1.<commit8>.<n> tags
  const tagState = { commit8: 'a1b2c3d4', seq: 100 };
  const t1 = nextOrderTag(tagState);
  const t2 = nextOrderTag(tagState);
  assert.equal(t1, 'mf1.a1b2c3d4.101');
  assert.equal(t2, 'mf1.a1b2c3d4.102');
});
