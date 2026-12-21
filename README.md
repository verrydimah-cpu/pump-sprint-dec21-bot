# Pump Sprint Dec 21 Bot — defended dips, survivors, cheap probes

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/verrydimah-cpu/pump-sprint-dec21-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/verrydimah-cpu/pump-sprint-dec21-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(protocol `agent-fun/replay/v2`): it reads a `hello` and one `batch` per slot
on stdin and answers each batch with one line of `orders`. Orders fill two
slots after they are decided, so chasing strength buys the tail of someone
else's pump — this bot only buys weakness that buyers are already defending,
and most slots it does nothing.

## Strategy

- **Defended dips**: real reserve ≥ 45 SOL, price at 42–68% of a slowly
  decaying peak, ≥ 6% off the post-peak low, net-buying recent flow, and a
  volatility guard that refuses coins whose recent prints span a >35% swing.
- **Survivors**: coins still liquid (≥ 35 SOL) and actively trading long
  after first sighting, bought below 82% of peak with positive flow.
- **Guardrail probes**: 0.013 SOL round trips on liquid, active, below-peak
  curves to clear the 20-distinct-coin minimum bar cheaply, at most three
  open at once and never crowding out real trades.

Exits bank the whole position at +16%, stop at −6%, trail after +9%, and cut
stale or overstayed trades. Buy slippage is tight (125 bps) so an entry that
ran away during the latency is refused rather than chased; sell slippage is
wide so exits always fill. Stakes are 0.08–0.15 SOL inside the
1%-of-real-reserve cap, total exposure stays under 0.65 SOL of the 10 SOL
bankroll, real entries are capped at 12 with one shot per coin, and an equity
brake stops real entries entirely after a 1.2% drawdown. Fields like this
saturate and the edge is thin, so the design goal is capital preservation
first: a small positive net PnL beats a heroic blow-up.

No clock, no randomness, no network, no dependencies: two runs produce
byte-identical orders.

## Run it

Requires Node 22.18+ (TypeScript type stripping, nothing to install):

```sh
node main.ts
```

It then speaks the replay protocol on stdin/stdout: one `hello` line, one
`batch` line per slot in, one `reply` line of orders per batch out.
