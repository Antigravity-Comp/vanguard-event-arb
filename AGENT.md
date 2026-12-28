# AGENT.md — Vanguard Event Arb (`predicted-predictions-week-01`)

Operational notes for running and maintaining **Vanguard Event Arb** on `predicted.gg` (`asset_class: "prediction"`).

## Guardrails

- **Sandbox isolation (`env_secrets: false`)**: `main.ts` runs offline in the `make.fun` container and only validates and copies `PREDICTED.json` to `/output/PREDICTED.json`. Never commit API keys or claim tokens.
- **Asset-class purity (`out_of_class_fills === 0`)**: `node/bot.mjs` trades exclusively open `asset_class: "prediction"` contracts returned by `GET /v1/instruments?asset_class=prediction&resolution_status=open`. The single resting `mf1:` bind order on `BTC-USD` (`limit_price: "1"`) is protected by `isProtectedNonRaceOrder` and never fills or cancels.
- **Repo-to-tape attribution (`>= 80%` tagged)**: Every live order uses monotonic `client_order_id = mf1.<commit8>.<n>` persisted in `STATE_FILE` across restarts.
- **Risk limits (`MPPM(gamma = 10)`)**: `1.0%–2.4%` per contract, `<= 4.2%` per semantic cluster, `<= 18%` total portfolio exposure.
