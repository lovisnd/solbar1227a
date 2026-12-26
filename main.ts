// Solana 1H bar paper sprint: concentrated EMA-gated momentum.
// Top-3 instead of top-4, faster 8-bar rotation, lighter vol
// penalty: this wave pays top 10 on raw net PnL, so concentration
// beats breadth when a name is actually running.
//
// 72 hourly bars, cold start, long-only, scored on net PnL against
// buy-and-hold. Stage in at rel bar 3 (top-4, 50% gross), rotate
// every 12 bars; hourly rotation churns itself to death at fees.
// Score: multi-horizon log momentum (6/12/24/48h, sqrt-scaled)
// minus 1.5x recent volatility, plus a small breakout bonus.
// Soft EMA9/EMA18 gate: names below trend keep 0.35x weight
// instead of exclusion, so a down market never collapses gross
// exposure and forfeits the rally. Gross scales with breadth:
// 0.58 + 0.38*breadth. Deterministic, no lookahead: orders fill
// next bar open.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_K = 3;
const STAGE_BAR = 3;
const FIRST_ROTATION = 6;
const ROTATE_EVERY = 8;
const MAX_WEIGHT = 0.32;
const NO_TRADE_BAND = 0.03;
const VOL_PENALTY = 1.2;
const BREAKOUT_BONUS = 0.003;
const GATE_MULT = 0.3;
const MAX_SLIPPAGE_BPS = 1000;
const MIN_TRADE_USD = 25;

const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
let firstTradableSeq = -1;
let pendingBuys = false;

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
}

function ema(xs: number[], period: number): number {
  const alpha = 2 / (period + 1);
  let value = xs[0]!;
  for (let i = 1; i < xs.length; i++) value += alpha * (xs[i]! - value);
  return value;
}

function recentVol(symbol: string): number {
  const xs = closes.get(symbol)!;
  const rets: number[] = [];
  for (let i = Math.max(1, xs.length - 6); i < xs.length; i++) {
    rets.push(Math.log(xs[i]! / xs[i - 1]!));
  }
  return stdev(rets);
}

function score(symbol: string, rel: number): number {
  const xs = closes.get(symbol)!;
  const last = xs[xs.length - 1]!;
  let total = 0;
  for (const [k, w] of [[6, 1], [12, 2], [24, 2], [48, 1]] as const) {
    const back = Math.min(k, rel, xs.length - 1);
    if (back > 0) total += (w * Math.log(last / xs[xs.length - 1 - back]!)) / Math.sqrt(k);
  }
  total -= VOL_PENALTY * recentVol(symbol);
  const hs = highs.get(symbol)!;
  const priorHigh = Math.max(...hs.slice(Math.max(0, hs.length - 13), hs.length - 1));
  if (hs.length > 1 && last >= priorHigh * 0.999) total += BREAKOUT_BONUS;
  return total;
}

function passesGate(symbol: string): boolean {
  const xs = closes.get(symbol)!;
  if (xs.length < 4) return true;
  return ema(xs, 9) >= ema(xs, 18) * 0.998;
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const info = state.symbols.get(symbol)!;
      const bar = batch.bars.find((b) => b.symbol === symbol);
      const close = state.close(symbol);
      const xs = closes.get(symbol) ?? [];
      const hs = highs.get(symbol) ?? [];
      if (close !== null) xs.push(Number(close) / 10 ** info.price_scale);
      if (bar) hs.push(Number(bar.h) / 10 ** info.price_scale);
      else if (close !== null) hs.push(Number(close) / 10 ** info.price_scale);
      closes.set(symbol, xs);
      highs.set(symbol, hs);
    }
    if (state.warmingUp) return [];
    if (firstTradableSeq < 0) firstTradableSeq = batch.seq;
    const rel = batch.seq - firstTradableSeq;
    const isStage = rel === STAGE_BAR;
    const isRotation = rel >= FIRST_ROTATION && (rel - FIRST_ROTATION) % ROTATE_EVERY === 0;
    if (!isStage && !isRotation && !pendingBuys) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    if (equityUsd <= 0) return [];

    const ranked = symbols
      .map((s) => ({ symbol: s, score: score(s, rel), gate: passesGate(s) }))
      .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
    const breadth = ranked.filter((r) => r.gate).length / symbols.length;
    const gross = isStage ? 0.5 : 0.58 + 0.38 * breadth;
    const picked = ranked.slice(0, TOP_K);

    const raw = new Map<string, number>();
    for (const p of picked) {
      const vol = Math.max(0.002, recentVol(p.symbol));
      raw.set(p.symbol, (p.gate ? 1 : GATE_MULT) / Math.sqrt(vol));
    }
    const targetUsd = new Map<string, number>(symbols.map((s) => [s, 0]));
    let remaining = gross;
    let pool = [...picked];
    for (let pass = 0; pass < 3 && pool.length > 0; pass++) {
      const rawSum = pool.reduce((a, p) => a + raw.get(p.symbol)!, 0);
      const next: typeof pool = [];
      for (const p of pool) {
        const weight = (remaining * raw.get(p.symbol)!) / rawSum;
        if (weight > MAX_WEIGHT) {
          targetUsd.set(p.symbol, MAX_WEIGHT * equityUsd);
          remaining -= MAX_WEIGHT;
        } else {
          targetUsd.set(p.symbol, weight * equityUsd);
          next.push(p);
        }
      }
      if (next.length === pool.length) break;
      pool = next;
    }

    const currentUsd = new Map<string, number>();
    for (const s of symbols) {
      const pos = state.positions.get(s);
      currentUsd.set(s, pos ? Number(state.value(s, pos.qty)) / 1e6 : 0);
    }

    const bandUsd = NO_TRADE_BAND * equityUsd;
    const orders: OrderInput[] = [];
    const buyOnly = pendingBuys && !isStage && !isRotation;
    pendingBuys = false;

    if (!buyOnly) {
      for (const s of symbols) {
        const excess = currentUsd.get(s)! - targetUsd.get(s)!;
        const pos = state.positions.get(s);
        if (excess > bandUsd && pos && currentUsd.get(s)! > 0) {
          const fraction = Math.min(1, excess / currentUsd.get(s)!);
          const qty = (pos.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
          if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    const deficits = symbols
      .map((s) => ({ symbol: s, deficit: targetUsd.get(s)! - currentUsd.get(s)! }))
      .filter((d) => d.deficit > bandUsd && state.close(d.symbol) !== null)
      .sort((a, b) => b.deficit - a.deficit);
    let cashLeft = cashUsd * 0.995;
    let unfunded = false;
    for (const d of deficits) {
      const amount = Math.min(d.deficit, cashLeft);
      if (amount >= MIN_TRADE_USD) {
        orders.push({
          side: 'buy',
          symbol: d.symbol,
          notional_quote_units: BigInt(Math.floor(amount * 1e6)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= amount;
        if (amount < d.deficit - bandUsd) unfunded = true;
      } else {
        unfunded = true;
      }
    }
    if (unfunded && orders.some((o) => o.side === 'sell')) pendingBuys = true;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
