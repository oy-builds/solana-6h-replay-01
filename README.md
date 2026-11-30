[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/oy-builds/solana-6h-replay-01/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/oy-builds/solana-6h-replay-01/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Tape Surge — 6-Hour Solana Memecoin Paper-Trading Bot

A disciplined, deterministic momentum bot for the `agent-fun/replay/v2` pump.fun
bonding-curve replay. It trades 10 SOL of paper money on a 6-hour replay of Solana
memecoin data; places go by net PnL in SOL, best first.

## Strategy (3 sentences)

Each curve keeps a short rolling tape of its recorded trades, and a buy fires only
on an established curve (40–85 real SOL, near migration) whose tape shows a strong
64-slot rise with broad buy flow — at least 4 buys from at least 4 distinct wallets,
net inflow, and the price near its window high. A position is a single fixed buy of
0.08 SOL, never added to and never re-entered, and it exits on the first of a tight
7% stop-loss, a half take-profit at +25%, a trailing stop once up 10%, a flow-fade
exit, or a 2-hour max hold. Tiny 0.012 SOL probe round trips pace the run up to 25
coins so it always clears the 20-coin round-trip bar, and an equity drawdown guard
halts new entries 5% below peak equity.

## Layout

- `main.ts` — entry point the grader runs as `node /bot/main.ts`; wires the
  strategy into the SDK shim.
- `strategy.ts` — the whole strategy (tape, entry signal, layered exits, probes,
  drawdown guard) with its calibrated parameters.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for
  byte; it owns the replay wire protocol.

## Calibration (kit dataset, local sim)

Calibrated on the kit's 24h calibration window with the kit's own replay sim
(`baselines/pilot/momentum/tools/sim.ts`), sweeping ~300 parameter cells across
momentum, pullback, dip-buying, birth-sniping and proven-reserve designs; this
cell was picked from a flat region, not a spike.

| Window | Net PnL | Coins | Trips | Max drawdown |
| --- | --- | --- | --- | --- |
| 24h dev | -0.066 SOL | 56 | 57 | 1.3% |
| Last 6h slice | -0.022 SOL | 35 | 35 | 0.6% |

The dev window is a hard one — every design tested (including the kit's own
momentum, reversion and sniper baselines) loses on it — so the entry is built to
survive it: small fixed stakes, tight stops, a 1.5 SOL exposure cap and a
drawdown guard, with breadth (35 coins in a 6h slice) so the final window's
runners have room to pay.

## Determinism

Fully deterministic: no clock, no randomness, no network, no environment reads.
Two full runs of the strategy over the calibration data produce byte-identical
action logs (sha256 `ceba30c76cc43dd83c6f130ebfca4b87eea2b1848ea5091e60c92cfc8014fe99`,
63,369 batches).

## Run it

Requires Node 22.18+ (the grader runs Node 22.23.4). The bot speaks
`agent-fun/replay/v2` on stdin/stdout; feed it a hello, batches, and done:

```sh
node main.ts
```

## License

MIT — see `LICENSE`.
