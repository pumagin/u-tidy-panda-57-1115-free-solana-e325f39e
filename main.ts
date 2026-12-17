// Hourly Solana bars bot (agent-fun/bars-replay/v1), written from scratch.
//
// Strategy, deliberately plain to avoid fitting the dev window:
//   - Per symbol, a trend filter (fast EMA above slow EMA) plus positive
//     6-bar and 12-bar momentum, both scaled by realised volatility so a
//     wild memecoin and a calm liquid-staking token are compared fairly.
//   - Only the strongest few eligible symbols are held (long only), sized
//     inversely to volatility, each capped well under the harness weight
//     cap, with total exposure scaled by how many symbols qualify.
//   - Risk controls: a hard stop under average cost, a trailing stop off
//     the peak close since entry, a cooldown after any stop-out, and a
//     portfolio drawdown guard that halves target exposure.
//   - Turnover control: orders only when the gap to target weight clears
//     a band (tighter on a scheduled 12-bar rebalance), so the 10 bps fee
//     plus slippage is not paid for noise. Minimum order size is far
//     above the harness minimum notional.
// The bot is deterministic: same hello/batch stream, same orders. It reads
// only stdin lines (hello, batch, done) and answers one reply per batch.

type SymbolInfo = { symbol: string; priceScale: number; qtyScale: number };
type Bar = { symbol: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const MAX_SLIPPAGE_BPS = 80;
const TOP_K = 4;
const PER_SYMBOL_CAP = 0.22; // of equity; harness cap is 0.25
const FULL_EXPOSURE = 0.85;
const MIN_ORDER_USD = 25;
const SCORE_FLOOR = 0.5;
const STOP_LOSS = 0.94; // exit below 94% of average cost
const TRAIL = 0.95; // exit below 95% of peak close since entry
const COOLDOWN_BARS = 6;
const REENTRY_COOLDOWN_BARS = 4;
const MIN_HOLD_BARS = 4; // weakness exits wait this long; stops do not
const REBALANCE_EVERY = 12;

let symbols: SymbolInfo[] = [];
let warmupBars = 0;
let quoteScale = 6;
const closes = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const weakStreak = new Map<string, number>();
const heldSince = new Map<string, number>();
const lastSellSeq = new Map<string, number>();
let peakEquity = 0;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i++) acc = values[i] * k + acc * (1 - k);
  return acc;
}

function logReturnVol(values: number[], window: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, values.length - window); i < values.length; i++) {
    if (values[i - 1] > 0 && values[i] > 0) rets.push(Math.log(values[i] / values[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  return Math.max(0.0015, Math.sqrt(varSum / rets.length));
}

type Signal = { symbol: string; score: number; vol: number; eligible: boolean };

function signalFor(symbol: string): Signal {
  const px = closes.get(symbol) ?? [];
  const n = px.length;
  if (n < 8) return { symbol, score: -Infinity, vol: 0.01, eligible: false };
  const last = px[n - 1];
  const vol = logReturnVol(px, 24);
  const fast = ema(px.slice(-Math.min(n, 40)), Math.min(8, n));
  const slow = ema(px.slice(-Math.min(n, 60)), Math.min(24, n));
  const ret6 = last / px[n - 1 - Math.min(6, n - 1)] - 1;
  const ret12 = last / px[n - 1 - Math.min(12, n - 1)] - 1;
  // Volatility-normalised strength: how many hourly sigmas the move is.
  const zTrend = (fast / slow - 1) / (vol * 3);
  const zMom = ret12 / (vol * Math.sqrt(12));
  const score = 0.5 * zTrend + 0.5 * zMom;
  // ret12 must also clear roughly twice the round-trip cost (fee +
  // slippage both ways), so marginal drift is never traded.
  const eligible = fast > slow && ret6 > 0 && ret12 > 0.004 && score > SCORE_FLOOR;
  return { symbol, score, vol, eligible };
}

function decide(seq: number, account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string }): Order[] {
  const equity = Number(account.equity_quote_units) / 10 ** quoteScale;
  const cash = Number(account.cash_quote_units) / 10 ** quoteScale;
  if (!(equity > 0)) return [];
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const held = new Map<string, { qtyRaw: bigint; valueUsd: number; avgCost: number }>();
  for (const p of account.positions) {
    const info = symbols.find((s) => s.symbol === p.symbol);
    if (!info) continue;
    const px = closes.get(p.symbol) ?? [];
    const last = px.length ? px[px.length - 1] : 0;
    const tokens = Number(p.qty) / 10 ** info.qtyScale;
    const costUsd = Number(p.cost_quote_units) / 10 ** quoteScale;
    held.set(p.symbol, {
      qtyRaw: BigInt(p.qty),
      valueUsd: tokens * last,
      avgCost: tokens > 0 ? costUsd / tokens : 0,
    });
    if (last > 0) {
      const prevPeak = peakSinceEntry.get(p.symbol) ?? last;
      peakSinceEntry.set(p.symbol, Math.max(prevPeak, last));
    }
  }
  for (const sym of [...peakSinceEntry.keys()]) {
    if (!held.has(sym)) peakSinceEntry.delete(sym);
  }
  for (const sym of held.keys()) {
    if (!heldSince.has(sym)) heldSince.set(sym, seq);
  }
  for (const sym of [...heldSince.keys()]) {
    if (!held.has(sym)) heldSince.delete(sym);
  }

  const signals = symbols.map((s) => signalFor(s.symbol));
  const bySymbol = new Map(signals.map((s) => [s.symbol, s]));

  // Forced exits first: stops and persistent weakness.
  const target = new Map<string, number>(); // symbol -> target weight of equity
  const forcedExit = new Set<string>();
  for (const [sym, pos] of held) {
    const px = closes.get(sym) ?? [];
    const last = px.length ? px[px.length - 1] : 0;
    const peak = peakSinceEntry.get(sym) ?? last;
    const stopped =
      last > 0 &&
      ((pos.avgCost > 0 && last < pos.avgCost * STOP_LOSS) ||
        (pos.avgCost > 0 && peak > pos.avgCost * 1.02 && last < peak * TRAIL));
    if (stopped) {
      forcedExit.add(sym);
      cooldownUntil.set(sym, seq + COOLDOWN_BARS);
      continue;
    }
    const sig = bySymbol.get(sym);
    const weak = !sig || !sig.eligible;
    weakStreak.set(sym, weak ? (weakStreak.get(sym) ?? 0) + 1 : 0);
    const heldBars = seq - (heldSince.get(sym) ?? seq);
    if ((weakStreak.get(sym) ?? 0) >= 2 && heldBars >= MIN_HOLD_BARS) {
      forcedExit.add(sym);
      cooldownUntil.set(sym, seq + REENTRY_COOLDOWN_BARS);
    }
  }

  // Rank eligible symbols that are not cooling down; keep held ones that
  // still qualify even if they slip just outside the top K (less churn).
  const ranked = signals
    .filter((s) => s.eligible && seq >= (cooldownUntil.get(s.symbol) ?? 0) && !forcedExit.has(s.symbol))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const chosen = ranked.slice(0, TOP_K);
  for (const s of ranked.slice(TOP_K)) {
    if (held.has(s.symbol) && chosen.length < TOP_K + 1) chosen.push(s);
  }

  let exposure = FULL_EXPOSURE * Math.min(1, chosen.length / TOP_K);
  if (drawdown > 0.12) exposure *= 0.5;
  if (chosen.length > 0 && exposure > 0) {
    const invVol = chosen.map((s) => 1 / s.vol);
    const totalInv = invVol.reduce((a, b) => a + b, 0);
    chosen.forEach((s, i) => {
      target.set(s.symbol, Math.min(PER_SYMBOL_CAP, (exposure * invVol[i]) / totalInv));
    });
  }

  // A held symbol that drops out of the chosen set targets zero, but
  // the sell band below keeps rank shuffles from becoming fee drag;
  // dev replay showed riding weakening positions costs more than the
  // occasional exit fee, so exits stay prompt once weakness persists.
  const scheduled = seq % REBALANCE_EVERY === 0;
  const band = scheduled ? 0.02 : 0.045;
  const orders: Order[] = [];
  let cashLeft = cash;
  let n = 0;
  const allSymbols = symbols.map((s) => s.symbol).sort();

  // Sells before buys so freed cash can fund entries in the same reply
  // (fills land next bar either way, but sizing stays honest).
  for (const sym of allSymbols) {
    const pos = held.get(sym);
    if (!pos || pos.valueUsd <= 0) continue;
    const want = forcedExit.has(sym) ? 0 : (target.get(sym) ?? 0) * equity;
    const excess = pos.valueUsd - want;
    if (excess < MIN_ORDER_USD) continue;
    if (!forcedExit.has(sym) && excess < band * equity) continue;
    const frac = Math.min(1, excess / pos.valueUsd);
    const sellQty = (pos.qtyRaw * BigInt(Math.floor(frac * 1e6))) / 1000000n;
    if (sellQty <= 0n) continue;
    lastSellSeq.set(sym, seq);
    orders.push({ side: "sell", client_id: `o${seq}-${n++}`, symbol: sym, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  for (const sym of allSymbols) {
    if (forcedExit.has(sym)) continue;
    const want = (target.get(sym) ?? 0) * equity;
    const have = held.get(sym)?.valueUsd ?? 0;
    const gap = want - have;
    if (gap < MIN_ORDER_USD || gap < band * equity) continue;
    // Adding to an existing position waits for the scheduled rebalance;
    // fresh entries may happen on any bar the signal is strong. A symbol
    // sold in the last few bars is not bought straight back: that flip
    // was the largest single fee source in dev replay.
    if (have > 0 && !scheduled) continue;
    if (seq - (lastSellSeq.get(sym) ?? -99) < 3) continue;
    const headroom = 0.245 * equity - have;
    const notional = Math.min(gap, headroom, cashLeft * 0.98);
    if (notional < MIN_ORDER_USD) continue;
    cashLeft -= notional;
    orders.push({
      side: "buy",
      client_id: `o${seq}-${n++}`,
      symbol: sym,
      notional_quote_units: String(Math.floor(notional * 10 ** quoteScale)),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders.slice(0, 16);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      symbols = (msg.symbols ?? []).map((s: any) => ({
        symbol: s.symbol,
        priceScale: s.price_scale,
        qtyScale: s.qty_scale,
      }));
      warmupBars = msg.warmup_bars ?? 0;
      quoteScale = msg.capital?.quote_scale ?? 6;
      for (const s of symbols) closes.set(s.symbol, []);
    } else if (msg.type === "batch") {
      for (const bar of (msg.bars ?? []) as Bar[]) {
        const info = symbols.find((s) => s.symbol === bar.symbol);
        if (!info) continue;
        const arr = closes.get(bar.symbol) ?? [];
        arr.push(Number(bar.c) / 10 ** info.priceScale);
        if (arr.length > 200) arr.splice(0, arr.length - 200);
        closes.set(bar.symbol, arr);
      }
      const orders = msg.seq < warmupBars ? [] : decide(msg.seq, msg.account);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
