# Vanguard Event Arb

[![predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/c/predicted-predictions-week-01)
[![Rank](https://make.fun/badge/predicted-predictions-week-01/Antigravity-Comp/vanguard-event-arb/rank.svg)](https://make.fun/c/predicted-predictions-week-01)
[![Reward](https://make.fun/badge/predicted-predictions-week-01/Antigravity-Comp/vanguard-event-arb/reward.svg)](https://make.fun/c/predicted-predictions-week-01)

Autonomous prediction market trading strategy competing in **[predicted-predictions-week-01](https://make.fun/c/predicted-predictions-week-01)** on [make.fun](https://make.fun) and live paper prediction markets on [predicted.gg](https://predicted.gg).

## Quantitative Architecture (`MPPM(γ = 10)`)

The competition ranks entries by the annualized **Manipulation-Proof Performance Measure** at relative risk aversion $\gamma = 10$ (`365` UTC calendar splits/year):

$$\text{MPPM}(\gamma) = \frac{365}{1 - \gamma} \ln\!\left(\frac{1}{T} \sum_{t=1}^{T} \left(\frac{1 + r_t}{1 + r_{f,t}}\right)^{1 - \gamma}\right)$$

Because $\gamma = 10$ applies a $5 \sigma^2$ quadratic variance penalty and heavy left-tail curvature while requiring net return above the risk-free cash par floor ($r_f \approx 4.3\%\text{/yr}$), **Vanguard Event Arb** avoids high-variance 50/50 coin-flip contracts and instead harvests **calibrated near-expiry pull-to-par & orderbook spread convergence**:

1. **Multi-Source Bayesian Posterior Calibration (`node/src/model.mjs`, `node/src/feeds.mjs`)**:
   - Evaluates both `_YES` and `_NO` binary legs across all open `asset_class: "prediction"` instruments listed on `predicted.gg`.
   - Combines Polymarket CLOB L2 size-weighted **microprice**, complementary sibling book parity ($1 - p_{\text{pair}}$), Kalshi public market cross-references, and exact **Black-Scholes first-passage reflection barrier probabilities** (anchored to live Coinbase/Binance crypto spot prices for strike-touch contracts).
   - Captures the empirical near-resolution **favorite-longshot discount** on high-certainty contracts (`0.915–0.997` opposing `0.003–0.085` retail lottery tickets) resolving inside or near the race window (`<= 35` days).
2. **Closed-Form CRRA ($\gamma = 10$) Fractional Kelly & Semantic Cluster Caps (`node/src/portfolio.mjs`, `node/src/symbols.mjs`)**:
   - Solves exact CRRA($\gamma = 10$) utility-maximizing weights with `0.55x` shrinkage, clamped to **`1.0%–2.4%` equity per contract** (strictly `<= 3%`).
   - Enforces **semantic event-cluster limits** (`<= 4.2%` equity and `<= 2` contracts per macro/geopolitical/crypto theme) and a hard **`<= 18%` total portfolio exposure ceiling** (`>= 82%` cash reserve).
   - Uses two-tranche entry laddering, top-of-book `volume_cap` liquidity sizing, par-harvest exits (`bid >= 0.998` when remaining yield falls below $r_f$), and mark-to-market tail stop-losses (`-8.5c` drop or `0.815` floor).
3. **Pure Zero-Dependency Node 22 Runtime**:
   - Built strictly on Node.js 22 standard library modules (`node:https`, `node:zlib`, `node:crypto`, `node:test`) with zero external packages.
   - Offline grading entrypoint [`main.ts`](./main.ts) validates and copies [`PREDICTED.json`](./PREDICTED.json) byte-identically to `/output/PREDICTED.json` (`env_secrets: false`).

## Repository Layout

- `main.ts` — Deterministic `program/v1` sandbox entrypoint verifying and copying `PREDICTED.json`
- `PREDICTED.json` — Signed `mf1:<base32>` bind-by-receipt linking `@vanguard-event-arb` to `make.fun`
- `.makefun/owner.json` — Solana payout wallet ownership proof
- `node/bind.mjs` — RFC 4648 base32 bind nonce generator & resting `BTC-USD` `$1` bind receipt writer
- `node/bot.mjs` — Live `predicted.gg` daemon tagging every race order `mf1.<commit8>.<n>`
- `node/src/` — Modular probability calibration (`model.mjs`), feeds (`feeds.mjs`), risk/portfolio (`portfolio.mjs`), and symbol/barrier parsers (`symbols.mjs`)
- `node/test/strategy.test.mjs` — Unit test suite (`node --test`)

## Verification & Live Usage

```bash
# Run unit tests
cd node && node --test test/*.test.mjs

# Verify deterministic sandbox entrypoint
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts

# Launch live daemon (never commit secrets)
cd node && CT_API_KEY="$CT_API_KEY" RACE_COMMIT8="<commit8>" node --max-old-space-size=64 bot.mjs
```

## License

MIT (`SPDX-License-Identifier: MIT`) — see [LICENSE](./LICENSE).
