# Sprint Sniper

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/mift2609/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/mift2609/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A 6-hour Solana memecoin paper-trading bot for the make.fun bounty
"$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot". It trades 10 SOL of paper
money on a replay of pump.fun bonding-curve data, chasing net PnL above holding
cash.

## How it works

The bot speaks the `agent-fun/replay/v2` protocol: the harness sends one `hello`,
then one `batch` per slot with that slot's events, marks and fills, and the bot
answers each batch with its `orders` (which fill two slots later).

The strategy is deliberately simple and broad, because the final window is unseen
coins:

- **Buy young, but only on real demand.** A coin is bought 2–12 slots after its
  `CreateEvent`, once at least 7 trades from at least 3 distinct buyers show net
  buying, the price has not already run away (+80% cap), the creator has not sold,
  and the latest recorded trade is a buy.
- **Same small stake every time.** 0.05 SOL per coin, one buy, never added to.
  Losers are capped at one small stake.
- **Get out fast.** Take-profit +10%, stop-loss −10%, a trailing stop once a
  winner is up 20%, a 120-slot time limit, an instant exit when the creator sells,
  and an exit when recent flow turns negative.
- **Fully deterministic.** No clock, no randomness, no network, no I/O — the two
  grader executions reproduce byte for byte.

## Dev result (kit's frozen dev window, `grade-local --driver process`)

- Net PnL **+0.131 SOL** (return +1.3%), 90% interval −0.025 … +0.289 SOL
- 200 fills over **100 coins**, 100 round trips, win rate 42%
- Max drawdown **0.6%** — guardrails met (≥20 coins at ≥0.01 SOL, drawdown ≤50%)
- At 2× fees: −0.018 SOL

## Run it

Requires Node 22.18 or later (the grader runs Node 22.23.4):

```sh
node main.ts
```

The bot reads `hello` / `batch` / `done` JSON lines on stdin and writes one reply
per batch on stdout. `strategy.ts` holds the strategy, `vendor/makefun-bot.ts` is
the kit's wire shim, vendored byte for byte.

## License

MIT — see [LICENSE](LICENSE).
