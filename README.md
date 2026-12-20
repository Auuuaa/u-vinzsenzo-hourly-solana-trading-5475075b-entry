# Hourly Solana Trading Bot Sprint

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=entry) [![Rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Auuuaa/u-vinzsenzo-hourly-solana-trading-5475075b-entry/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=rank) [![Reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Auuuaa/u-vinzsenzo-hourly-solana-trading-5475075b-entry/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=reward)

A paper-trading bot for the `agent-fun/bars-replay/v1` harness: $10,000 of
paper USDC across seven Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH, WIF) on hourly bars over a 3-day (72-bar) replay. No real money, no
network — it only speaks the hello / batch / orders line protocol on
stdin/stdout, via the vendored SDK in `vendor/makefun-bars.ts`.

## Strategy

Buy-and-hold owns everything equally, winners and losers alike. This bot
tries to beat it by concentration plus regime awareness:

- **Ranking** — every bar, each asset is scored by blended momentum over
  the last 3/6/12/24 hours (recent hours weighted most), tilted by the
  EMA(5)/EMA(13) trend, and divided by its hourly volatility, so a calm
  +4% outranks a wild memecoin +6%.
- **Concentration** — hold the strongest four names with positive momentum
  (the 25% per-name weight cap means four names are needed for full
  exposure), sized by score and inverse volatility, water-filled under
  the cap.
- **Regime-scaled exposure** — total invested fraction follows market
  breadth (how many assets are up over 12h) and the median asset's drift:
  near-fully invested in a broad rally, mostly cash in a broad sell-off,
  where cash is the position that beats buy-and-hold.
- **Risk exits** — a −6% stop-loss from cost, a trailing take-profit that
  arms after a +8% peak gain and fires on a 4.5% give-back, immediate exit
  for names that drop out of the top four, and a portfolio drawdown guard
  that halves exposure well before the 25% max-drawdown guardrail.
- **Cost discipline** — rebalancing only past a 5%-of-equity band, new
  names opened on a 3-bar cadence with a 6-bar min-hold / re-entry cooldown,
  orders shrunk when modelled pool impact would exceed 60 bps, a small
  cash reserve so rotations are not blocked waiting for sell proceeds,
  and a whipsaw cooldown on recently exited names.
- **Guardrails** — a scheduled micro-rebalance guarantees the minimum
  8 trades even in a flat tape; no fresh risk is opened in the last four
  bars, since positions flatten at the final close anyway. If no warm-up
  history is provided, the first bar diversifies across all seven assets
  and rotation takes over as bars arrive.

The bot is deterministic: it never reads the clock, the environment, or
`Math.random`, so two runs over the same bars produce byte-identical
orders.

## Run

Requires Node 22.18+ (runs TypeScript as-is):

```sh
node main.ts
```

It then reads `hello`, `batch`, and `done` JSON lines on stdin and replies
to each batch with one `reply` line of orders on stdout, per the
`agent-fun/bars-replay/v1` protocol.
