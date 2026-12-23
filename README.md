# Hourly Solana Trend Gate — cash first, concentration ladder

Entry for the make.fun bounty
[Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
($2.03 pool, top 5 paid). Free entry. Competition page:
https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e
Bounty page:
https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/gevakenzie7/hourly-solana-trend-gate/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/gevakenzie7/hourly-solana-trend-gate/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)

`main.ts` (Node 22+, no dependencies, self-contained
agent-fun/bars-replay/v1 protocol) trades hourly bars across FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH and WIF with one mechanism:

- **Trend gate, cash first.** Breadth (tokens up over 24h) scales total
  exposure from a 25% probe in a collapsing tape to fully invested in a
  broad one; a 6% equity drawdown brake halves exposure again.
- **Concentration ladder.** Inside that exposure, relative strength
  (48h/24h/12h return per unit of hourly volatility) tilts weight to the
  leader at the 25% cap and the runner-up next, while the two weakest
  tokens are dropped unless breadth is strong. Adds only pyramid
  positions already green; losers are never averaged down.
- **Ride, then bank.** A 10% trailing stop and 8% hard stop cut broken
  trends; at +12% half is banked once and the runner rides.
- **Slow rotation.** Targets reset every 12 bars behind a 3%-of-equity
  no-trade band, keeping fee/slippage/impact turnover low.

Deterministic: no clock, environment or randomness, so two replay runs
produce byte-identical action logs.
