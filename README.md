# pumpfun-6h-sprint-free

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/aygal01/pumpfun-6h-sprint-free/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/aygal01/pumpfun-6h-sprint-free/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint. It watches every pump.fun bonding curve from creation and buys only once a curve has proved it can pull real money in — when its real SOL reserve first crosses 20 SOL (main tier) or 8 SOL (filler tier). Winners are ridden with a fast take-profit and a trailing stop; losers are cut on a hard stop, a flow reversal, a big sell, or a creator sell. Paper money only: no network, no secrets, no clock, no randomness — the same replay always produces the same orders.

## Run it

```sh
node main.ts
```

The harness feeds the replay on stdin (one JSON line per message: `hello`, then one `batch` per slot, then `done`) and the bot answers each batch with one reply line carrying that slot's orders. Node 22 or later runs the TypeScript as-is; no dependencies, no build step.

## How it works

- `main.ts` — the wire: speaks agent-fun/replay/v2 on stdin/stdout, keeps the account, positions, curves and pending orders current, and validates every order before sending it.
- `strategy.ts` — the trading logic: threshold entries, take-profit / trailing-stop / stop-loss exits, flow and dev-sell exits, and a retry of any sell the market rejects or fails.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
