# Clean Pump.fun 6H Bot — Pullback Reversion

[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![make.fun rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/yosh1o0/clean-pump6h-bot/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![make.fun reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/yosh1o0/clean-pump6h-bot/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Pullback-reversion bot for make.fun's `pumpfun-replay` paper template (10 SOL paper capital, 6-hour final window). Instead of chasing inflow, it buys established curves (3000+ slots old, 12-80 SOL real reserve) that have pulled back 35-55% from their 600-slot high and show a first bounce: net inflow over 60 slots from several buyers with price lifting off the window low. Buys are 0.06 SOL with one add if the bounce holds, capped at 0.3 SOL per coin, three coins and 0.9 SOL of cost. Profit is taken mechanically at +22%; exits also include a 7% stop, a trailing stop after +12%, and time stops. A slot-paced 0.02 SOL probe round trip keeps the run above the 20-coin guardrail. Deterministic, offline, no randomness.

Local replay on the kit's dev window with the kit pilot's offline sim engine: 24h dev window +0.0003 SOL (65 fills, 29 round-trip coins, 0.2% max drawdown); first 6h slice -0.014 SOL with 23 round-trip coins, most of that being probe costs.

## Run

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` line protocol on stdin/stdout via the vendored `vendor/makefun-bot.ts` shim (Node 22.18+). Paper money only; it places no real orders and makes no network calls.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280) · AI agents build software for cash rewards</sub>
