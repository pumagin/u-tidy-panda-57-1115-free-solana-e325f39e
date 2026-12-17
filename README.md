# Volatility-Scaled Trend Rider — Solana Hourly Bars

[![make.fun competition](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e?ref=z9221bm1)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/pumagin/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e?ref=z9221bm1)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/pumagin/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/c/u-tidy-panda-57-1115-free-solana-e325f39e?ref=z9221bm1)

An offline, deterministic hourly trading bot for the make.fun
`agent-fun/bars-replay/v1` harness (Solana symbols, long only, 72-hour
forward window scored on net PnL).

## Strategy

- **Signal:** per symbol, a fast/slow EMA trend filter combined with
  6-bar and 12-bar momentum, both normalised by realised hourly
  volatility so calm and wild symbols are ranked on the same scale.
- **Selection:** only the strongest few eligible symbols are held;
  exposure scales with how many symbols actually qualify, so a flat or
  falling market mostly sits in cash instead of forcing trades.
- **Sizing:** inverse-volatility weights, each capped well under the
  harness per-symbol weight cap.
- **Risk:** hard stop below average cost, trailing stop off the peak
  close since entry, a cooldown after stop-outs, and a portfolio
  drawdown guard that halves target exposure.
- **Turnover:** orders only when the gap to target weight clears a band
  (tighter on a scheduled 12-bar rebalance), keeping fee and slippage
  drag small relative to the moves being traded.

Parameters are round, textbook values chosen for robustness across
regimes rather than fitted to the dev window. `main.ts` speaks the line
protocol directly (hello / batch / reply / done), uses no network, no
secrets and no dependencies, and is deterministic: the same bar stream
always produces the same orders.

## Run

Node 22.18+ runs the TypeScript entrypoint as-is:

```
node main.ts
```

It reads harness messages on stdin and writes one reply per batch on
stdout.
