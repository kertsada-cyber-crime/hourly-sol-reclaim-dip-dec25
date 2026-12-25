// ReclaimDip — Hourly SOL/USDC paper-trading bot (bars-replay/v1).
//
// Strategy (from the design spec, written fresh here):
//   Entry legs, evaluated per symbol per bar (dip > trend-dip > momentum):
//     1. Dip:        24h return <= -4% AND Wilder RSI(7) < DIP_RSI
//     2. Trend-dip:  24h return >= +3% AND 8h return <= -2.5% AND RSI(7) in [35, 60]
//     3. Momentum:   breadth >= 5/7 assets with 24h return > 0 AND 24h return >= +6%
//                     AND close > EMA(12) AND RSI(7) < 70
//   Exits (staged): sell HALF at +HALF_TP% from entry; the rest at TP +8%,
//     trailing stop -3% from the peak, stop-loss -5.5%, or a 12-bar time-stop.
//   Sizing: up to 4 slots x 25% of equity; 6-bar cooldown per symbol after an exit.
//   Sells are emitted before buys each bar; sell proceeds never fund buys in
//   the same reply (buys are sized from the cash on hand at the start of the bar).
//   Fully deterministic: no clock, environment, or randomness anywhere.
//
// Protocol: NDJSON over stdin/stdout, implemented directly in this file.
// Orders decided on bar k fill at bar k+1's open (harness latency = 1).

import { createInterface } from "node:readline";

// ---- Tunable constants (one place, so variants are single edits) ----
const DIP_RSI = 28; // dip leg: RSI(7) must be below this
const HALF_TP = 0.05; // sell half the position at +5% from entry
const FULL_TP = 0.08; // sell the rest at +8% from entry
const TRAIL = 0.03; // trailing stop: -3% from the peak close
const STOP_LOSS = -0.055; // stop-loss: -5.5% from entry
const TIME_STOP = 12; // bars held before the time-stop fires
const COOLDOWN = 6; // bars to wait per symbol after an exit
const MAX_SLOTS = 4; // max simultaneous positions
const MAX_WEIGHT_BPS = 2500; // 25% of equity per position
const RSI_PERIOD = 7;
const EMA_PERIOD = 12;
const MAX_SLIPPAGE_BPS = 100;

// ---- Types for the wire protocol ----
type Side = "buy" | "sell";
interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: "hello";
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}
interface Fill {
  client_id: string;
  symbol: string;
  side: Side;
  status: "filled" | "rejected";
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}
interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}
interface Order {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---- Per-symbol market history ----
interface SymInfo {
  priceScale: number;
  qtyScale: number;
  closes: number[]; // close prices in USDC per unit (float)
}
interface Held {
  entryPrice: number; // USDC per unit, from the fill price (or cost if unknown)
  peak: number; // highest close seen since entry
  entrySeq: number; // seq of the bar the buy was decided on
  halfSold: boolean;
}

const symbols = new Map<string, SymInfo>();
let quoteScale = 6;
let warmupBars = 0;
let seq = -1;
let cash = 0n;
let equity = 0n;
let minNotional = 1_000_000n;
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>(); // symbol -> first seq allowed to buy again
const heldQty = new Map<string, bigint>(); // symbol -> qty held (bigint, from account)
let orderCounter = 1;

function nextClientId(): string {
  return `o${orderCounter++}`;
}

// Wilder RSI(7) over the close history. Needs at least RSI_PERIOD + 1 closes.
function rsi(closes: number[]): number | null {
  if (closes.length < RSI_PERIOD + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= RSI_PERIOD; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / RSI_PERIOD;
  let avgLoss = loss / RSI_PERIOD;
  for (let i = RSI_PERIOD + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (RSI_PERIOD - 1) + g) / RSI_PERIOD;
    avgLoss = (avgLoss * (RSI_PERIOD - 1) + l) / RSI_PERIOD;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

// EMA(12) over the close history, seeded on the first close.
function ema(closes: number[]): number | null {
  if (closes.length === 0) return null;
  const k = 2 / (EMA_PERIOD + 1);
  let e = closes[0];
  for (let i = 1; i < closes.length; i++) e = closes[i] * k + e * (1 - k);
  return e;
}

// Return over `n` bars: close / close[n bars ago] - 1. Null without enough history.
function retN(closes: number[], n: number): number | null {
  if (closes.length <= n) return null;
  const prev = closes[closes.length - 1 - n];
  if (prev === 0) return null;
  return closes[closes.length - 1] / prev - 1;
}

// Value of `qty` units of `sym` at its latest close, in quote units (bigint).
function positionValue(sym: string, qty: bigint): bigint {
  const info = symbols.get(sym);
  if (!info || info.closes.length === 0) return 0n;
  const priceRaw = BigInt(Math.round(info.closes[info.closes.length - 1] * 10 ** info.priceScale));
  return (
    (qty * priceRaw * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(info.qtyScale + info.priceScale)
  );
}

// Entry price (USDC/unit) implied by a position's cost, used only if no fill record exists.
function costEntryPrice(sym: string, qty: bigint, cost: bigint): number {
  const info = symbols.get(sym);
  if (!info || qty === 0n) return 0;
  const priceRaw =
    (cost * 10n ** BigInt(info.qtyScale + info.priceScale)) /
    (qty * 10n ** BigInt(quoteScale));
  return Number(priceRaw) / 10 ** info.priceScale;
}

function decideOrders(batch: Batch): Order[] {
  const orders: Order[] = [];
  const warmingUp = warmupBars > 0 && seq < warmupBars;

  // --- Fold fills in first: track entries, half-sales, exits, cooldowns. ---
  for (const f of batch.fills) {
    if (f.status !== "filled") continue;
    const info = symbols.get(f.symbol);
    if (!info) continue;
    const price = Number(f.price) / 10 ** info.priceScale;
    if (f.side === "buy") {
      const prev = held.get(f.symbol);
      if (prev) {
        // Top-up (should not happen: we never add to a held symbol): blend entry.
        prev.entryPrice = (prev.entryPrice + price) / 2;
        prev.peak = Math.max(prev.peak, price);
      } else {
        held.set(f.symbol, {
          entryPrice: price,
          peak: price,
          entrySeq: f.decided_bar,
          halfSold: false,
        });
      }
    } else {
      const rec = held.get(f.symbol);
      const remaining = heldQty.get(f.symbol) ?? 0n;
      if (rec && remaining === 0n) {
        // Fully out.
        held.delete(f.symbol);
        cooldownUntil.set(f.symbol, f.decided_bar + COOLDOWN);
      } else if (rec) {
        // Partial sale: the half-TP leg.
        rec.halfSold = true;
      }
    }
  }

  // --- Refresh held records from the account snapshot. ---
  const accountQty = new Map<string, bigint>();
  for (const p of batch.account.positions) {
    accountQty.set(p.symbol, BigInt(p.qty));
    if (!held.has(p.symbol)) {
      const close = symbols.get(p.symbol)?.closes;
      const last = close && close.length > 0 ? close[close.length - 1] : 0;
      const entry = costEntryPrice(p.symbol, BigInt(p.qty), BigInt(p.cost_quote_units));
      held.set(p.symbol, {
        entryPrice: entry > 0 ? entry : last,
        peak: Math.max(entry, last),
        entrySeq: seq,
        halfSold: false,
      });
    }
  }
  heldQty.clear();
  for (const [s, q] of accountQty) heldQty.set(s, q);
  for (const s of [...held.keys()]) {
    if (!accountQty.has(s)) held.delete(s);
  }

  // --- Update peaks from today's closes. ---
  for (const [sym, rec] of held) {
    const info = symbols.get(sym);
    if (info && info.closes.length > 0) {
      rec.peak = Math.max(rec.peak, info.closes[info.closes.length - 1]);
    }
  }

  if (warmingUp) return [];

  // --- Exits first: staged half-TP, full TP, trailing stop, stop-loss, time-stop. ---
  const exitedThisBar = new Set<string>();
  for (const [sym, rec] of held) {
    const info = symbols.get(sym);
    if (!info || info.closes.length === 0) continue;
    const close = info.closes[info.closes.length - 1];
    const qty = heldQty.get(sym) ?? 0n;
    if (qty === 0n || rec.entryPrice <= 0) continue;
    const ret = close / rec.entryPrice - 1;
    const peakRet = rec.peak / rec.entryPrice - 1;
    const barsHeld = seq - rec.entrySeq;

    if (!rec.halfSold && ret >= HALF_TP) {
      // Sell half.
      const half = qty / 2n;
      if (half > 0n) {
        orders.push({
          side: "sell",
          client_id: nextClientId(),
          symbol: sym,
          qty: half.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        rec.halfSold = true; // mark now; the fill confirms it next bar
      }
      continue;
    }
    const trailHit = close <= rec.peak * (1 - TRAIL);
    const stopHit = ret <= STOP_LOSS;
    const tpHit = rec.halfSold && ret >= FULL_TP;
    const timeHit = barsHeld >= TIME_STOP;
    // Trailing stop only arms once the position has been in profit at some point.
    if (tpHit || stopHit || timeHit || (trailHit && rec.peak > rec.entryPrice)) {
      void peakRet;
      orders.push({
        side: "sell",
        client_id: nextClientId(),
        symbol: sym,
        qty: qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      exitedThisBar.add(sym);
      // Cooldown starts at this decision bar; the fill confirms next bar.
      cooldownUntil.set(sym, seq + COOLDOWN);
      held.delete(sym);
    }
  }

  // --- Entries: dip > trend-dip > momentum, sized from cash on hand. ---
  // Breadth for the momentum leg: assets with a positive 24h return.
  let breadth = 0;
  for (const [, info] of symbols) {
    const r24 = retN(info.closes, 24);
    if (r24 !== null && r24 > 0) breadth++;
  }

  const openSlots = MAX_SLOTS - held.size;
  if (openSlots <= 0) return orders;

  // Candidates in priority order: dip legs first, then trend-dip, then momentum.
  const dip: string[] = [];
  const trendDip: string[] = [];
  const momentum: string[] = [];
  for (const [sym, info] of symbols) {
    if (held.has(sym) || exitedThisBar.has(sym)) continue;
    if (info.closes.length < 25) continue;
    if (seq < (cooldownUntil.get(sym) ?? -1)) continue;
    const r24 = retN(info.closes, 24);
    const r8 = retN(info.closes, 8);
    const r = rsi(info.closes);
    if (r24 === null || r === null) continue;
    const close = info.closes[info.closes.length - 1];
    if (r24 <= -0.04 && r < DIP_RSI) {
      dip.push(sym);
      continue;
    }
    if (r24 >= 0.03 && r8 !== null && r8 <= -0.025 && r >= 35 && r <= 60) {
      trendDip.push(sym);
      continue;
    }
    if (breadth >= 5 && r24 >= 0.06 && r < 70) {
      const e = ema(info.closes);
      if (e !== null && close > e) momentum.push(sym);
    }
  }

  // Within a leg, buy the most oversold (lowest RSI) first — deterministic order.
  const byRsi = (a: string, b: string) => {
    const ra = rsi(symbols.get(a)!.closes) ?? 50;
    const rb = rsi(symbols.get(b)!.closes) ?? 50;
    return ra - rb || (a < b ? -1 : a > b ? 1 : 0);
  };
  dip.sort(byRsi);
  trendDip.sort(byRsi);
  momentum.sort(byRsi);
  const candidates = [...dip, ...trendDip, ...momentum];

  let cashLeft = cash; // sells in this reply do NOT fund buys
  let slotsLeft = openSlots;
  for (const sym of candidates) {
    if (slotsLeft <= 0) break;
    if (orders.length >= 16) break;
    // 25% of equity, capped by the cash actually on hand.
    const target = (equity * BigInt(MAX_WEIGHT_BPS)) / 10_000n;
    const room = target - positionValue(sym, heldQty.get(sym) ?? 0n);
    const notional = room < cashLeft ? room : cashLeft;
    if (notional < minNotional) continue;
    orders.push({
      side: "buy",
      client_id: nextClientId(),
      symbol: sym,
      notional_quote_units: notional.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= notional;
    slotsLeft--;
  }
  return orders;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const text = line.trim();
    if (text === "") continue;
    const msg = JSON.parse(text) as Hello | Batch | { type: "done"; seq: number };
    if (msg.type === "hello") {
      const hello = msg as Hello;
      quoteScale = hello.capital.quote_scale;
      warmupBars = hello.warmup_bars ?? 0;
      minNotional = BigInt(hello.fees.min_notional_quote_units);
      cash = BigInt(hello.capital.quote_units);
      equity = cash;
      for (const s of hello.symbols) {
        symbols.set(s.symbol, { priceScale: s.price_scale, qtyScale: s.qty_scale, closes: [] });
      }
    } else if (msg.type === "batch") {
      const batch = msg as Batch;
      seq = batch.seq;
      cash = BigInt(batch.account.cash_quote_units);
      equity = BigInt(batch.account.equity_quote_units);
      for (const b of batch.bars) {
        const info = symbols.get(b.symbol);
        if (info) info.closes.push(Number(b.c) / 10 ** info.priceScale);
      }
      const orders = decideOrders(batch);
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      break;
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
