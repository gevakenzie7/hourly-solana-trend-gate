// Hourly Solana trend-gate bot (agent-fun/bars-replay/v1, self-contained).
//
// Mechanism (one idea, executed deep): cash first, concentration second.
//  - Trend gate: breadth = how many of the 7 tokens are up over 24h. Exposure
//    scales with breadth: a collapsing tape holds mostly cash (25% floor
//    probe so the trade-count guardrail still clears), a broad tape is
//    fully invested. A 6% equity drawdown brake halves exposure again.
//  - Concentration ladder: inside that exposure the basket is tilted hard
//    toward relative strength (48h/24h/12h return per unit of hourly vol):
//    the leader is weighted to the 25% cap, the runner-up next, the two
//    weakest are dropped entirely unless breadth is strong. Winners are
//    pyramided (adds only into positions already green, plus a mid-cycle
//    ladder add for a leader up >3% in a broad tape); losers are never
//    averaged down.
//  - Exits ride momentum instead of harvesting small targets: a 10%
//    trailing stop from the peak close, an 8% hard stop versus cost, and
//    a staged bank (sell half once at +12%, let the runner ride).
//  - Slow rotation: targets reset every 12 bars with a 3%-of-equity
//    no-trade band, so turnover (10bps fee + 5bps slippage + pool impact
//    per side) stays low.
//
// Deterministic: no clock, no environment, no randomness; ties break by
// symbol name. Orders decided on bar k fill at bar k+1's open (latency 1);
// sells in a reply never fund buys in the same reply, so buys are sized
// from cash on hand only.

import { createInterface } from 'node:readline';

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface Pos { qty: bigint; cost: bigint }

const MAX_SLIPPAGE_BPS = 1000;
const CADENCE = 12;          // bars between target resets
const BAND = 0.02;           // no-trade band, fraction of equity
const TRAIL = 0.10;          // trailing stop from peak close
const STOP = 0.08;           // hard stop versus cost
const BANK_AT = 0.12;        // staged bank trigger
const COOLDOWN = 12;         // bars before re-entering a stopped symbol
const EXP_FLOOR = 0.15;      // cash-first probe exposure in a weak tape
const EXP_COLD = 0.55;       // cold-start basket before any trend is readable
const WEIGHT_CAP = 0.245;    // stay just under the 25% max-weight cap

const closes = new Map<string, number[]>();
const peaks = new Map<string, number>();
const banked = new Set<string>();
const cooldownUntil = new Map<string, number>();
let symbols: string[] = [];
let warmupBars = 0;
let peakEquity = 0;
let orderSeq = 0;

function ret(sym: string, n: number): number | null {
  const c = closes.get(sym);
  if (!c || c.length <= n) return null;
  return c[c.length - 1] / c[c.length - 1 - n] - 1;
}

function vol(sym: string, n: number): number {
  const c = closes.get(sym);
  if (!c || c.length <= n) return 0.01;
  const rs: number[] = [];
  for (let i = c.length - n; i < c.length; i++) rs.push(c[i] / c[i - 1] - 1);
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length);
  return Math.max(sd, 0.001);
}

function decide(seq: number, cash: bigint, equity: bigint, positions: Map<string, Pos>,
                latest: Map<string, bigint>, valueOf: (s: string, q: bigint) => bigint): Order[] {
  const orders: Order[] = [];
  const UNIT = 1e6; // quote units per USDC; all sizing below is in USDC
  const eq = Number(equity) / UNIT;
  if (eq <= 0) return orders;
  peakEquity = Math.max(peakEquity, eq);
  const hist = Math.min(...symbols.map((s) => closes.get(s)?.length ?? 0));
  const cold = hist < 7; // final window starts cold: no warm-up history
  const n24 = Math.min(24, hist - 1);
  const n48 = Math.min(48, hist - 1);
  const n12 = Math.min(12, hist - 1);

  // Relative-strength score: slow momentum first (48h + 24h), a little 12h,
  // scaled by hourly volatility so a calm leader beats a wild one.
  const score = new Map<string, number>();
  for (const s of symbols) {
    const r24 = ret(s, n24) ?? 0;
    const r48 = ret(s, n48) ?? r24;
    const r12 = ret(s, n12) ?? 0;
    score.set(s, (r24 + 0.4 * r48 + 0.2 * r12) / Math.sqrt(vol(s, n24)));
  }
  const ranked = cold ? [...symbols] : [...symbols].sort((a, b) => {
    const d = (score.get(b) ?? 0) - (score.get(a) ?? 0);
    return d !== 0 ? d : a < b ? -1 : 1;
  });
  const breadth = cold ? 4 : symbols.filter((s) => (ret(s, n24) ?? -1) > 0).length;

  // Trend gate: breadth-scaled exposure, cash first; drawdown brake on top.
  // Cold start holds a 55% equal basket from bar 0 so an up window is not
  // missed while the gate is still learning, then the gate takes over.
  let exposure = cold ? EXP_COLD : Math.min(1, Math.max(EXP_FLOOR, (breadth - 0.5) / 3.8));
  if (eq < peakEquity * 0.94) exposure *= 0.45;

  const traded = seq - warmupBars;
  const sold = new Set<string>();
  const sell = (s: string, qty: bigint) => {
    if (qty <= 0n) return;
    orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol: s, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    sold.add(s);
  };

  // Hard exits every bar: trailing stop, hard stop, staged bank.
  for (const s of symbols) {
    const p = positions.get(s);
    const c = closes.get(s);
    if (!p || !c || c.length === 0) { peaks.delete(s); banked.delete(s); continue; }
    const px = c[c.length - 1];
    peaks.set(s, Math.max(peaks.get(s) ?? px, px));
    const value = Number(valueOf(s, p.qty)) / UNIT;
    const gain = p.cost > 0n ? value / (Number(p.cost) / UNIT) - 1 : 0;
    if (px < (peaks.get(s) ?? px) * (1 - TRAIL) || gain < -STOP) {
      sell(s, p.qty);
      cooldownUntil.set(s, seq + COOLDOWN);
      peaks.delete(s); banked.delete(s);
    } else if (gain > BANK_AT && !banked.has(s)) {
      sell(s, p.qty / 2n);
      banked.add(s);
    }
  }

  let cashAvail = Number(cash) / UNIT;
  const buy = (s: string, amount: number) => {
    const cur = positions.has(s) ? Number(valueOf(s, positions.get(s)!.qty)) / UNIT : 0;
    const room = WEIGHT_CAP * eq - cur;
    const amt = Math.min(amount, cashAvail * 0.98, room);
    if (amt < 50) return;
    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol: s,
                  notional_quote_units: BigInt(Math.floor(amt * UNIT)).toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashAvail -= amt;
  };

  // Concentration ladder add between resets: pyramid a proven leader.
  const leader = ranked[0];
  if (traded % 6 === 0 && traded % CADENCE !== 0 && breadth >= 4 && leader && !sold.has(leader)) {
    const p = positions.get(leader);
    if (p && p.cost > 0n) {
      const value = Number(valueOf(leader, p.qty)) / UNIT;
      if (value / (Number(p.cost) / UNIT) - 1 > 0.03 && value < WEIGHT_CAP * eq) buy(leader, 0.04 * eq);
    }
  }

  if (traded % CADENCE !== 0) return orders;

  // Target weights: equal basket tilted to the ladder, weakest dropped
  // unless the tape is broad; whole basket scaled by the trend gate.
  const tilt = cold ? new Map<string, number>() : new Map<string, number>([
    [ranked[0], 0.11], [ranked[1], 0.05],
    [ranked[ranked.length - 1], -0.05], [ranked[ranked.length - 2], -0.03],
  ]);
  for (const s of symbols) {
    if (sold.has(s) || !latest.has(s)) continue;
    let targetW = exposure * (1 / symbols.length + (tilt.get(s) ?? 0));
    if (!cold && breadth < 5 && ranked.slice(-2).includes(s)) targetW = 0;
    targetW = Math.min(Math.max(targetW, 0), WEIGHT_CAP);
    const p = positions.get(s);
    const cur = p ? Number(valueOf(s, p.qty)) / UNIT : 0;
    const diff = eq * targetW - cur;
    if (diff < -BAND * eq && p && cur > 0) {
      const frac = Math.min(1, -diff / cur);
      sell(s, BigInt(Math.floor(Number(p.qty) * frac)));
    } else if (diff > BAND * eq) {
      if (!p && (cooldownUntil.get(s) ?? -1) > seq) continue;
      // Pyramid winners: adds only into positions green or barely red.
      if (p && p.cost > 0n && cur / (Number(p.cost) / UNIT) - 1 < -0.015) continue;
      buy(s, diff);
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let hello: any = null;
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      hello = msg;
      symbols = msg.symbols.map((s: any) => s.symbol);
      warmupBars = msg.warmup_bars ?? 0;
      for (const s of symbols) closes.set(s, []);
      continue;
    }
    if (msg.type === 'done') break;
    if (msg.type !== 'batch' || !hello) continue;
    const latest = new Map<string, bigint>();
    for (const b of msg.bars) {
      closes.get(b.symbol)?.push(Number(BigInt(b.c)));
      latest.set(b.symbol, BigInt(b.c));
    }
    // Symbols with no fresh bar keep their last close in history alignment:
    // pad any symbol shorter than the longest so lookbacks stay bar-aligned.
    const longest = Math.max(...symbols.map((s) => closes.get(s)?.length ?? 0));
    for (const s of symbols) {
      const c = closes.get(s)!;
      while (c.length < longest) c.push(c.length ? c[c.length - 1] : 0);
      if (c.length && c[c.length - 1] > 0) latest.set(s, BigInt(Math.round(c[c.length - 1])));
    }
    const positions = new Map<string, Pos>();
    for (const p of msg.account.positions) positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
    const meta = new Map<string, any>(hello.symbols.map((s: any) => [s.symbol, s]));
    const valueOf = (s: string, q: bigint): bigint => {
      const m = meta.get(s); const px = latest.get(s);
      if (!m || px === undefined) return 0n;
      return (q * px * 10n ** BigInt(hello.capital.quote_scale)) / 10n ** BigInt(m.qty_scale + m.price_scale);
    };
    const warming = warmupBars > 0 && msg.seq < warmupBars;
    const orders = warming ? [] : decide(msg.seq, BigInt(msg.account.cash_quote_units),
                                         BigInt(msg.account.equity_quote_units), positions, latest, valueOf);
    // Still track peaks during warm-up is unnecessary (flat), but history
    // above already records every warm-up close for the trend gate.
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  }
  rl.close();
  process.stdin.destroy();
}

await main();
