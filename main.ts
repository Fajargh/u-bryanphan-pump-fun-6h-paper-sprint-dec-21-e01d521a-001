// Second-Wave Flow Scalper — entrypoint for the pump.fun 6H paper sprint.
//
// The grader runs `node /bot/main.ts` and speaks agent-fun/replay/v2 over
// stdin/stdout: a hello (10 SOL paper capital, caps, fees, seed), then one
// batch per slot carrying that slot's CreateEvent / TradeEvent /
// CompleteEvent records plus the fills of earlier orders, and expects
// exactly one reply of orders per batch. The vendored shim in
// vendor/makefun-bot.ts (the kit's sdk/ts/makefun-bot.ts, copied byte for
// byte as the kit intends) owns that wire protocol and keeps the account,
// positions and curve reserves current; strategy.ts holds every trading
// decision and is a pure function of the batch stream — no clock, no
// randomness, no network — so the two grading executions agree exactly.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

// Trade with the shipped parameter set: small stakes on second-wave flow,
// pre-committed exits, a loss-budget guard, and a pacer that keeps the
// 20-coin round-trip guardrail on schedule. See strategy.ts and README.md.
await runBot(createStrategy(DEFAULT_PARAMS));
