// ReclaimDip — Hourly SOL/USDC paper-trading bot (Dec 25 edition).
//
// Deterministic long-only rotation on the solana-bars-1h replay harness
// (protocol agent-fun/bars-replay/v1, spoken here directly over NDJSON
// stdin/stdout — no vendored SDK, no external code).
//
// Idea: the edge in this market is buying a genuine washout, not a shallow
// dip and not a raw momentum breakout. So the main leg only buys when TWO
// independent oversold signals agree in the same bar — a 24h washout of at
// least 4% AND a Wilder RSI(7) below 28 — and then harvests in two stages
// (half at +4%, the rest rides to +8% with a 3% trailing stop), because in
// a choppy hourly market a single take-profit either leaves money on the
// table or never triggers. Two smaller legs insure the regimes where the
// dip leg goes quiet: a pullback inside an uptrend, and a broad momentum
// day (breadth >= 5) where staying in cash would lose to buy-and-hold.
//
// Rules of the harness, respected here:
//   - orders decided on bar k fill at bar k+1's open; a sell's proceeds
//     never fund a buy in the same reply, so buys are sized from cash on hand
//   - max 25% of equity per symbol, max 4 open slots, max 16 orders/bar
//   - no clock, no environment, no randomness: every decision is a pure
//     function of the bars received so far, so two runs log identically

import { createInterface } from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';
const MAX_SLIPPAGE_BPS = 1000; // 10%: hourly open gaps are ~0.05%, this never binds
const RSI_PERIOD = 7;
const DIP_RSI = 26; // dip leg needs RSI(7) below this (deep oversold, not shallow)
const DIP_RET24 = -0.04; // ... and a 24h washout of at least 4%
const TREND_RET24 = 0.03; // trend-dip leg: up 3%+ over 24h ...
const TREND_RET8 = -0.025; // ... but pulled back 2.5%+ over the last 8h
const TREND_RSI_LO = 35;
const TREND_RSI_HI = 60;
const MOM_RET24 = 0.06; // momentum leg: up 6%+ over 24h ...
const MOM_BREADTH = 5; // ... with at least 5 of 7 assets up over 24h
const TP_HALF = 0.05; // sell half the position at +5%
const TP_FULL = 0.08; // sell the rest at +8%
const TRAIL = 0.03; // ... or 3% below the peak once half is sold
const STOP = -0.055; // hard stop at -5.5%
const TIME_STOP = 12; // give up after 12 bars without a target
const COOLDOWN = 6; // bars to wait before re-entering a symbol just exited
const MAX_SLOTS = 4;
const WEIGHT_BPS = 2500;
const MIN_NOTIONAL = 1000000n; // 1 USDC, the harness minimum

type Side = 'buy' | 'sell';

interface OrderOut {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface SymInfo {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[];
}

interface Track {
  bars: number; // bars held (counted from the first batch the position shows up)
  peak: number; // best return vs cost seen so far
  halfSold: boolean;
}

const symbols = new Map<string, SymInfo>();
const tracks = new Map<string, Track>();
const cooldownUntil = new Map<string, number>();
let seq = -1;
let warmupBars = 0;
let quoteScale = 6;
let cash = 0n;
let equity = 0n;
let orderNo = 1;

function priceOf(info: SymInfo, rawClose: bigint): number {
  return Number(rawClose) / 10 ** info.priceScale;
}

function valueOf(info: SymInfo, qty: bigint, rawClose: bigint): bigint {
  return (
    (qty * rawClose * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(info.qtyScale + info.priceScale)
  );
}

function qtyForValue(info: SymInfo, value: bigint, rawClose: bigint): bigint {
  return (
    (value * 10n ** BigInt(info.qtyScale + info.priceScale)) /
    (rawClose * 10n ** BigInt(quoteScale))
  );
}

/** Wilder RSI over the full close history (seeded on the first 7 changes). */
function rsi(closes: number[], period: number): number | null {
  if (closes.length < period + 1) return null;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) avgGain += d;
    else avgLoss -= d;
  }
  avgGain /= period;
  avgLoss /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

/** EMA over the full close history, seeded with the SMA of the first `period` closes. */
function ema(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let e = 0;
  for (let i = 0; i < period; i++) e += closes[i];
  e /= period;
  for (let i = period; i < closes.length; i++) e = closes[i] * k + e * (1 - k);
  return e;
}

function ret(closes: number[], barsBack: number): number | null {
  if (closes.length <= barsBack) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - barsBack];
  if (then === 0) return null;
  return now / then - 1;
}

function decide(batch: any): OrderOut[] {
  const orders: OrderOut[] = [];
  if (seq < warmupBars) return orders; // warm-up batches: every order would be rejected

  const account = batch.account;
  cash = BigInt(account.cash_quote_units);
  equity = BigInt(account.equity_quote_units);

  // Fold this batch's bars into history first (signals read the close just seen).
  for (const bar of batch.bars as any[]) {
    const info = symbols.get(bar.symbol);
    if (info) info.closes.push(priceOf(info, BigInt(bar.c)));
  }

  // Current positions, with live return vs cost.
  const held = new Map<string, { qty: bigint; cost: bigint; ret: number }>();
  for (const p of account.positions as any[]) {
    const info = symbols.get(p.symbol);
    if (!info || info.closes.length === 0) continue;
    const qty = BigInt(p.qty);
    const cost = BigInt(p.cost_quote_units);
    if (qty === 0n || cost === 0n) continue;
    const rawClose = BigInt(
      Math.round(info.closes[info.closes.length - 1] * 10 ** info.priceScale),
    );
    const value = valueOf(info, qty, rawClose);
    held.set(p.symbol, { qty, cost, ret: Number(value) / Number(cost) - 1 });
  }

  // Drop tracking for positions that are gone; start their cooldown.
  for (const sym of [...tracks.keys()]) {
    if (!held.has(sym)) {
      tracks.delete(sym);
      cooldownUntil.set(sym, seq + COOLDOWN);
    }
  }

  // --- Exits (sells first; their proceeds do not fund this reply's buys). ---
  const fullySold = new Set<string>();
  for (const [sym, pos] of held) {
    let track = tracks.get(sym);
    if (!track) {
      track = { bars: 0, peak: pos.ret, halfSold: false };
      tracks.set(sym, track);
    }
    track.bars += 1;
    if (pos.ret > track.peak) track.peak = pos.ret;

    const info = symbols.get(sym)!;
    const rawClose = BigInt(
      Math.round(info.closes[info.closes.length - 1] * 10 ** info.priceScale),
    );
    let sellQty: bigint | null = null;
    if (pos.ret >= TP_FULL || pos.ret <= STOP || track.bars >= TIME_STOP) {
      sellQty = pos.qty; // full exit: target hit, hard stop, or out of time
    } else if (!track.halfSold && pos.ret >= TP_HALF) {
      sellQty = pos.qty / 2n; // bank half at +4%, let the rest ride
      track.halfSold = true;
    } else if (track.halfSold && pos.ret <= track.peak - TRAIL && track.peak > TP_HALF) {
      sellQty = pos.qty; // trailing stop on the riding half
    }
    if (sellQty !== null && sellQty > 0n) {
      orders.push({
        side: 'sell',
        client_id: `s${seq}-${sym}-${orderNo++}`,
        symbol: sym,
        qty: sellQty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      if (sellQty === pos.qty) fullySold.add(sym);
    }
  }

  // --- Entries. ---
  // Breadth: how many assets are up over 24h (the regime gate for momentum).
  let breadth = 0;
  for (const info of symbols.values()) {
    const r24 = ret(info.closes, 24);
    if (r24 !== null && r24 > 0) breadth += 1;
  }

  interface Candidate {
    sym: string;
    leg: number; // 0 dip, 1 trend-dip, 2 momentum (priority order)
    score: number; // within a leg: deeper washout / stronger pullback first
  }
  const candidates: Candidate[] = [];
  for (const info of symbols.values()) {
    const sym = info.symbol;
    if (held.has(sym)) continue; // already holding (a slot sold in full this reply frees next bar)
    if (info.closes.length < 25) continue; // need a full 24h lookback
    if ((cooldownUntil.get(sym) ?? -1) > seq) continue;
    const r24 = ret(info.closes, 24);
    const r8 = ret(info.closes, 8);
    const r = rsi(info.closes, RSI_PERIOD);
    if (r24 === null || r8 === null || r === null) continue;
    if (r24 <= DIP_RET24 && r < DIP_RSI) {
      candidates.push({ sym, leg: 0, score: r24 });
    } else if (r24 >= TREND_RET24 && r8 <= TREND_RET8 && r >= TREND_RSI_LO && r <= TREND_RSI_HI) {
      candidates.push({ sym, leg: 1, score: r8 });
    } else if (
      breadth >= MOM_BREADTH &&
      r24 >= MOM_RET24 &&
      r < 70 &&
      (ema(info.closes, 12) ?? Infinity) < info.closes[info.closes.length - 1]
    ) {
      candidates.push({ sym, leg: 2, score: -r24 });
    }
  }
  candidates.sort((a, b) => a.leg - b.leg || a.score - b.score);

  const occupied = held.size - fullySold.size;
  const slots = Math.max(0, MAX_SLOTS - occupied);
  const picks = candidates.slice(0, slots);
  if (picks.length > 0 && cash > MIN_NOTIONAL) {
    const perPick = cash / BigInt(picks.length);
    for (const pick of picks) {
      const cap = (BigInt(WEIGHT_BPS) * equity) / 10000n;
      const notional = perPick < cap ? perPick : cap;
      if (notional < MIN_NOTIONAL) continue;
      orders.push({
        side: 'buy',
        client_id: `b${seq}-${pick.sym}-${orderNo++}`,
        symbol: pick.sym,
        notional_quote_units: notional.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }

  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      if (msg.protocol !== PROTOCOL) throw new Error(`unsupported protocol ${msg.protocol}`);
      quoteScale = msg.capital.quote_scale;
      warmupBars = msg.warmup_bars ?? 0;
      cash = BigInt(msg.capital.quote_units);
      equity = cash;
      for (const s of msg.symbols) {
        symbols.set(s.symbol, { symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale, closes: [] });
      }
    } else if (msg.type === 'batch') {
      seq = msg.seq;
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
