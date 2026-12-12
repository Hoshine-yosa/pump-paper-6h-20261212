# Early Breadth Paper Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Hoshine-yosa/pump-paper-6h-20261212/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Hoshine-yosa/pump-paper-6h-20261212/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A pumpfun-replay/v2 paper-trading bot (no real funds) that races the proof of demand: it enters in a coin's first minutes only when buying is already broad (ten-plus distinct wallets in a minute), one-sided (buys at least triple the sells), and backed by real SOL reserves, then exits fast — +42% take-profit, -15% stop, trailing stop, 550-slot time stop and stale-tape exits (a completed curve takes no orders, so that holding is left to the harness close). Tickets are small and respect the harness order cap; strict candidates always trade first, and a breadth-pace guard adds a smaller, looser tier buying never-traded coins only when distinct round trips fall behind the guardrail. Deterministic NDJSON in/out.

## Run

Node 22, no dependencies: `node main.ts` (image/game entries write to `/output`, or `$MAKEFUN_OUTPUT_DIR` locally; trading bots speak the replay protocol on stdin/stdout).

## License

MIT — see LICENSE.
