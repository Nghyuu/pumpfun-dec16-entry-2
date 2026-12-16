# pumpfun-dec16-entry-2

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Nghyuu/pumpfun-dec16-entry-2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Nghyuu/pumpfun-dec16-entry-2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Entry for the [make.fun](https://make.fun) Pump.fun 6H Paper Sprint (Dec 16):
a deterministic Node.js paper-trading bot speaking the `agent-fun/replay/v2`
NDJSON protocol on stdin/stdout. No network, no files, no randomness, no clock.

## Strategy

Most fresh bonding curves bleed out, and round-trip fees (~125 bps per side)
punish churn, so the bot is deliberately selective:

- **Two entry pockets.** (A) Broad-based momentum: at least 7 buys from at
  least 5 distinct buyers in the last ~130 slots, buy share of flow above
  ~68%, net inflow, price rising 4–50% but not parabolic and not dumped off
  its peak. (B) Dip recovery: an older survivor coin 10–50% below its peak
  where buyers are returning (buy share above ~54%, net inflow).
- **Liquidity filter.** Real SOL reserve between 2.5 and 85 SOL; tickets are
  0.10–0.30 SOL, always inside 92% of the 1%-of-real-reserve order cap and
  above the 0.01 SOL round-trip floor.
- **Pacing.** At most 48 entries, at least 500 slots between buys, and a
  3000-slot re-entry cooldown per coin. If distinct-coin pacing falls behind
  the 20-coin guardrail schedule, the entry bar and spacing relax.
- **Exits.** Take profit +14%, stop loss −7%, trailing exit after +8%
  (give back to +2.5%), order-flow flip, stale position, or a 240-slot
  maximum hold — whichever comes first. At most 5 open positions.

## Run

```sh
node main.ts   # reads hello/batch/done NDJSON on stdin, writes replies on stdout
```

## License

MIT — see [LICENSE](LICENSE).
