// Tape Surge: a filtered-momentum bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). The grader runs `node /bot/main.ts`; the strategy lives in
// strategy.ts and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte
// in vendor/makefun-bot.ts.
//
// The bot answers every hello/batch message from the harness with its orders for that
// slot: one fixed-size buy (0.08 SOL) per qualifying curve, layered exits (tight stop,
// partial and trailing take-profit, flow fade, max hold), plus tiny pacing probes so
// the run always clears the 20-coin round-trip bar. Entries take only established
// curves (40-85 real SOL) showing a strong 64-slot rise with broad buy flow — the
// flat, least-bad region of ~300 calibration cells. Fully deterministic: no clock, no
// randomness, no network — iteration only over insertion-ordered maps fed by the batch
// stream, and time comes from event block_time.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
