# ReclaimDip — Hourly SOL/USDC Paper Trading Bot

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/kertsada-cyber-crime/hourly-sol-reclaim-dip-dec25/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/kertsada-cyber-crime/hourly-sol-reclaim-dip-dec25/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc)

Entry for the [Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) on make.fun — a deterministic hourly paper-trading bot on the `solana-bars-1h` replay harness, scored by Net PnL against buy-and-hold over a 72-hour forward window.

## Strategy

**ReclaimDip** buys genuine washouts, not shallow dips. The main leg only fires when two independent oversold signals agree in the same bar — a 24h washout of at least 4% **and** Wilder RSI(7) below 28 — then harvests in two stages: half the position at +4%, the rest rides to +8% with a 3% trailing stop. Two smaller legs insure the regimes where the dip leg goes quiet:

1. **Dip (main):** 24h return ≤ −4% and RSI(7) < 28.
2. **Trend-dip:** 24h return ≥ +3% but 8h return ≤ −2.5% (pullback inside an uptrend), RSI(7) 35–60.
3. **Momentum (rally insurance):** breadth ≥ 5 of 7 assets up over 24h, 24h return ≥ +6%, close above EMA(12).

**Risk management:** 4 slots × 25% of equity, hard stop −5.5%, 12-bar time stop, 6-bar cooldown per symbol after an exit. Long-only, no leverage, no shorting. Fully deterministic — every decision is a pure function of the bars received so far (no clock, environment, or randomness), so two runs produce byte-identical action logs.

## Implementation

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol directly over NDJSON stdin/stdout (no vendored SDK, no dependencies — plain Node 22, `node main.ts`). Orders decided on bar *k* fill at bar *k+1*'s open; sells are issued before buys each bar, and buys are sized from cash on hand since a sell's proceeds never fund the same reply's buys.

## Dev grade

Graded locally with the kit (`node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process --worktree`) on the frozen 136-bar dev window (29 Oct–3 Nov 2026), where buy-and-hold scores −869.34 USDC. Final variant (RSI dip 28, half-TP +5%): **net PnL +567.84 USDC** (+5.68%, 90% interval +99.60..+1,054.01), 19 trades over 6 symbols, win rate 70.0%, max drawdown 2.48%, Sharpe 0.1146, fees 49.17 USDC (+517.89 USDC at 2x fees). Deterministic: L1 regrade reproduced byte for byte (action_log_sha256 `0bc12e39a1a860427701d64f641401d80474d95fdc9e633329357b5e6a4af2b4`).
