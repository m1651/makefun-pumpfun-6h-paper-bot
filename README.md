# Pump.fun 6H Paper Bot — Early-Momentum Scalper

[![Competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/m1651/makefun-pumpfun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/m1651/makefun-pumpfun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`agent-fun/replay/v2`, 10 SOL paper capital, 6h pump.fun replay).

## Strategy

Watch every bonding curve from its `CreateEvent` and keep a short rolling tape of
its trades. Buy one small fixed stake (0.08 SOL, no pyramiding) when a young curve
shows a violent fresh burst: at least 20 distinct buyers and 1 SOL of net inflow
inside a 5-slot window, price up 8%+ and sitting near its window high, with the
creator barely involved (under 0.25 SOL of creator buys in the create slot, and
never after the creator sells).

Exit whole on the first of: a 10% stop-loss, a trailing stop once up 10% (sell on
a 15% fall from the peak), net-flow fade, a single 5 SOL dump, the creator
selling, or a 2400-slot time limit. There is no fixed take-profit — the few
runners pay for the many small losers.

A pace-based probe keeps the guardrails safe: if filled orders or distinct coins
lag the pace prorated over the 6h window, the bot opens tiny 0.02 SOL probe round
trips on liquid curves and sells them as soon as the buy lands, guaranteeing the
20-coin / 0.01 SOL round-trip bar.

## Layout

- `main.ts` — the whole bot (Node 22 runs its TypeScript as-is, stdlib only).
  It speaks `agent-fun/replay/v2` on stdin/stdout via the kit SDK shim in
  `vendor/makefun-bot.ts`; each batch of orders the bot emits per slot is
  deterministic — no clock, no randomness, no network.
- `LICENSE` — MIT.

## Local test

Grade with the kit's local grader, or run the pilot sim tools in the kit
(`baselines/pilot/momentum/tools/backtest.ts`) against this entry's strategy.
