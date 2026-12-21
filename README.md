# Second-Wave Flow Scalper

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Fajargh/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a-001/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Fajargh/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a-001/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint on
make.fun (`pumpfun-replay/v2`, 10 SOL paper capital, ranked by net PnL on a
future 6-hour window). Paper money only; no real funds are traded.

## Strategy

Most pump.fun curves die in their first burst. This bot ignores the launch
chaos and only joins a **second wave**: a coin 1,200–4,000 slots old whose
last 240 slots show several distinct wallets pushing net SOL in, sell flow
still a minority of buy flow, no single wallet dominating, and price
grinding up near its window high without having gone vertical. Real SOL
reserve must sit between 3 and 15 SOL — liquid enough to exit, not yet
mature.

- **Sizing:** 0.15 SOL per position (further clipped by the harness cap of
  1% of real reserve per order), at most 4 main positions, hard cap on
  total cost at risk. No single coin can hurt the run.
- **Exits, decided before entry:** take-profit +35%, hard stop-loss −12%,
  a trailing stop that arms at +12% and trails 10% from peak value, a
  catastrophic flow-fade exit, a 1,200-slot time stop, and a 3,500-slot
  hard holding cap. Sells go out with wide slippage so exits always land.
- **Loss budget:** new entries stop if estimated equity falls below
  9.55 SOL, bounding what a hostile window can cost.
- **Guardrail pacer:** the minimum bar is a ≥0.01 SOL round trip on at
  least 20 distinct coins with max drawdown ≤50%. If distinct
  round-tripped coins lag the pace toward that bar, the bot opens tiny
  0.02 SOL probe round trips on the most liquid recently-traded curve.
- **Deterministic:** no clock, no randomness, no network, no environment
  reads — a pure function of the hello/batch stream, so both grading
  executions produce identical order logs.

Parameters were chosen on the kit's dev window by sweeping each knob and
keeping the middle of the region that stayed positive, not the single best
cell. Launch-window and early-age variants, flow-fade exits at tight
thresholds, and pyramiding adds all lost money on dev and were rejected.

## Dev-window result (kit local simulator)

| Metric | Value |
| --- | --- |
| Net PnL | **+0.120 SOL** |
| Fills | 114 |
| Distinct coins | 50 |
| Round trips | 57 (16 winning) |
| Max drawdown | 1.04% |

For comparison on the same dev window, the kit's pilot baselines scored
−9.39 SOL (momentum), −4.04 SOL (reversion) and −0.48 SOL (sniper) with
their shipped settings. The dev window is one small sample; the final
window is future chain data, so this is evidence of behaviour, not a
forecast.

## Run it

```sh
node main.ts
```

The grader speaks `agent-fun/replay/v2` over stdin/stdout: a `hello`, then
one `batch` per slot, expecting one reply of `orders` per batch.
`vendor/makefun-bot.ts` is the kit SDK shim vendored byte for byte;
`strategy.ts` holds every trading decision. Node 22.18+ runs the
TypeScript as-is; nothing to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=8cvj6bwy&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)</sub>
