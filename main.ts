// Hourly Solana Trading Bot Sprint — paper trading on agent-fun/bars-replay/v1.
//
// Idea: a 72-bar sprint is won by concentration in whatever is actually
// trending, not by owning everything equally (that is just buy-and-hold).
// Every bar we rank the seven assets by risk-adjusted momentum over the
// last 3/6/12/24 hourly bars, hold the strongest four (the 25% weight cap
// means four names are needed for full exposure), size them by score and
// inverse volatility, and scale total exposure by market breadth so a
// broad sell-off parks most of the book in cash instead of riding it down.
// Per-position stop-loss and trailing take-profit cut names that roll over.
// Rebalancing only happens past a materiality band, so fees (10 bps) and
// pool impact are not spent on noise, but a scheduled micro-rebalance
// guarantees the minimum-trades guardrail even in a flat tape.
//
// Deterministic: no clock, no environment, no Math.random. All state is
// derived from the hello/batch lines alone, so two runs match byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

const SCORED_BARS = 72; // 3 UTC days of hourly bars
const HOLD_COUNT = 4; // names held at once (cap is 25% each)
const WEIGHT_CAP = 0.24; // stay a hair under caps.max_weight_bps
const BAND = 0.05; // rebalance only past 5% of equity drift
const MIN_HOLD = 6; // bars before a merely-dropped name is rotated out
const STOP_LOSS = -0.06; // exit a position down 6% from cost
const TRAIL_ARM = 0.08; // trailing exit arms after +8% peak gain
const TRAIL_GIVEBACK = 0.045; // ...and fires on a 4.5% fall from that peak
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500; // exits should fill even in a fast tape
const MAX_IMPACT_BPS = 60n; // shrink an order rather than pay more impact

// ------------------------------------------------------------ price history

interface Series {
  closes: number[]; // USDC price per unit, oldest first
}

const history = new Map<string, Series>();
const peakWhileHeld = new Map<string, number>(); // best close since entry
const enteredAt = new Map<string, number>(); // trading-bar index of entry
const soldAt = new Map<string, number>(); // trading-bar index of last exit
const rejectCooldownUntil = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const meta = state.symbols.get(symbol);
  const scale = meta === undefined ? 0 : meta.price_scale;
  return Number(BigInt(raw)) / 10 ** scale;
}

function recordBars(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    let s = history.get(bar.symbol);
    if (s === undefined) {
      s = { closes: [] };
      history.set(bar.symbol, s);
    }
    s.closes.push(priceOf(state, bar.symbol, bar.c));
    if (s.closes.length > 240) s.closes.splice(0, s.closes.length - 240);
  }
}

// ----------------------------------------------------------------- features

function ret(closes: number[], bars: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  const then = closes[n - 1 - back]!;
  if (then <= 0) return 0;
  return closes[n - 1]! / then - 1;
}

function ema(closes: number[], span: number): number {
  const n = closes.length;
  if (n === 0) return 0;
  const k = 2 / (span + 1);
  let v = closes[Math.max(0, n - 60)]!;
  for (let i = Math.max(0, n - 60) + 1; i < n; i++) v += k * (closes[i]! - v);
  return v;
}

function hourlyVol(closes: number[]): number {
  const n = closes.length;
  const look = Math.min(24, n - 1);
  if (look < 4) return 0.01;
  const rs: number[] = [];
  for (let i = n - look; i < n; i++) {
    if (closes[i - 1]! > 0) rs.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rs.length < 4) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.max(0.0025, Math.sqrt(variance));
}

interface Signal {
  symbol: string;
  score: number; // risk-adjusted momentum, higher is stronger
  r3: number;
  r6: number;
  r12: number;
  r24: number;
  vol: number;
  trendUp: boolean; // fast EMA above slow EMA
  barsSeen: number;
}

function signalFor(symbol: string): Signal | null {
  const s = history.get(symbol);
  if (s === undefined || s.closes.length === 0) return null;
  const c = s.closes;
  const r3 = ret(c, 3);
  const r6 = ret(c, 6);
  const r12 = ret(c, 12);
  const r24 = ret(c, 24);
  const vol = hourlyVol(c);
  const fast = ema(c, 5);
  const slow = ema(c, 13);
  const last = c[c.length - 1]!;
  // Blend horizons with the weight on 12-24h: in hourly crypto the 3h
  // move is mostly noise, and chasing it just pays fees to whipsaw.
  // Then divide by volatility so a calm +4% outranks a wild +6% memecoin.
  const raw = 0.15 * r3 + 0.25 * r6 + 0.35 * r12 + 0.25 * r24;
  const trendTilt = slow > 0 ? (fast / slow - 1) * 0.6 : 0;
  const aboveSlow = slow > 0 ? last / slow - 1 : 0;
  const score = (raw + trendTilt + 0.25 * aboveSlow) / (vol * 4 + 0.01);
  return {
    symbol,
    score,
    r3,
    r6,
    r12,
    r24,
    vol,
    trendUp: fast >= slow,
    barsSeen: c.length,
  };
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// --------------------------------------------------------------- allocation

// Total invested fraction from market breadth and the median asset's drift.
// In a broad rally we want to be nearly fully in (buy-and-hold is); in a
// broad fall, cash is the position that beats buy-and-hold.
function targetExposure(signals: Signal[]): number {
  const breadth = signals.filter((s) => s.r12 > 0).length;
  const med6 = median(signals.map((s) => s.r6));
  const med12 = median(signals.map((s) => s.r12));
  const med3 = median(signals.map((s) => s.r3));
  if (med3 < -0.025 && breadth <= 2) return 0.12; // crash hour(s)
  if (med6 < -0.012 || breadth <= 1) return 0.3;
  if (breadth >= 5 && med12 > 0.01) return 0.94;
  if (breadth >= 5 && med12 > 0) return 0.82;
  if (breadth >= 4 && med12 > 0) return 0.72;
  // A short bounce inside a falling 12h tape is not a regime change:
  // cap exposure until the median asset is actually rising over 12h.
  if (med12 < -0.01) return 0.3;
  if (med12 < 0) return 0.45;
  if (breadth <= 2) return 0.42;
  return 0.58;
}

// Pick the names to hold and their target weights (fractions of equity).
// A name only qualifies with positive blended momentum, except that we
// always keep at least the single strongest name if it is merely flat, so
// the book is never forced to sit out a quiet tape entirely.
function targetWeights(signals: Signal[], exposure: number): Map<string, number> {
  const ranked = [...signals].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const eligible = ranked.filter(
    (s) => s.score > 0.1 && (s.r12 > 0 || s.r6 > 0.01) && s.r24 > -0.08,
  );
  let picks = eligible.slice(0, HOLD_COUNT);
  if (picks.length === 0 && ranked.length > 0 && ranked[0]!.r6 > -0.01) {
    // Nothing has real momentum: hold only the single strongest name at
    // capped size rather than spreading into a falling tape.
    picks = [ranked[0]!];
    exposure = Math.min(exposure, 0.24);
  }
  const weights = new Map<string, number>();
  if (picks.length === 0) return weights;
  // Conviction weights: score shifted positive, damped by volatility.
  const raw = picks.map((s) => Math.max(0.15, s.score) / (1 + s.vol * 18));
  const total = raw.reduce((a, b) => a + b, 0);
  // Water-fill under the per-name cap so capped excess flows to the rest.
  let remaining = exposure;
  const open = new Set(picks.map((s) => s.symbol));
  for (let round = 0; round < picks.length && open.size > 0; round++) {
    const openRaw = picks
      .filter((s) => open.has(s.symbol))
      .reduce((a, s) => a + raw[picks.indexOf(s)]!, 0);
    let cappedAny = false;
    for (const s of picks) {
      if (!open.has(s.symbol)) continue;
      const share = (remaining * raw[picks.indexOf(s)]!) / Math.max(openRaw, 1e-12);
      if (share >= WEIGHT_CAP) {
        weights.set(s.symbol, WEIGHT_CAP);
        remaining -= WEIGHT_CAP;
        open.delete(s.symbol);
        cappedAny = true;
      }
    }
    if (!cappedAny) {
      for (const s of picks) {
        if (!open.has(s.symbol)) continue;
        weights.set(s.symbol, (remaining * raw[picks.indexOf(s)]!) / Math.max(openRaw, 1e-12));
      }
      open.clear();
    }
    void total;
  }
  return weights;
}

// ------------------------------------------------------------------- orders

function shrinkForImpact(state: BarsState, symbol: string, amount: bigint): bigint {
  const impact = state.impactBps(symbol, amount);
  if (impact === null || impact <= MAX_IMPACT_BPS || impact === 0n) return amount;
  return (amount * MAX_IMPACT_BPS) / impact;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    recordBars(state, batch);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
      if (fill.status === 'rejected' && fill.reason === 'max_slippage') {
        rejectCooldownUntil.set(fill.symbol, state.seq + 2);
      }
    }
    if (state.warmingUp) return []; // build history only; orders would reject

    const barIndex = state.seq - state.warmupBars; // 0 = first scored bar
    if (barIndex === SCORED_BARS - 1) return []; // last bar: orders reject after_end
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    if (equity > peakEquity) peakEquity = equity;
    const unit = 10 ** state.hello.capital.quote_scale; // quote units per USDC
    const minTrade = BigInt(Math.round(120 * unit)); // well above min notional
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;

    const signals: Signal[] = [];
    for (const symbol of state.symbols.keys()) {
      const sig = signalFor(symbol);
      if (sig !== null) signals.push(sig);
    }
    if (signals.length === 0) return [];
    const bySymbol = new Map(signals.map((s) => [s.symbol, s]));

    // Track peaks / entries for held names (entry = first bar we see it).
    for (const [symbol, pos] of state.positions) {
      const close = history.get(symbol)?.closes.at(-1);
      if (close === undefined || pos.qty === 0n) continue;
      if (!enteredAt.has(symbol)) enteredAt.set(symbol, barIndex);
      const prev = peakWhileHeld.get(symbol);
      if (prev === undefined || close > prev) peakWhileHeld.set(symbol, close);
    }
    for (const symbol of [...enteredAt.keys()]) {
      if (!state.positions.has(symbol)) {
        enteredAt.delete(symbol);
        peakWhileHeld.delete(symbol);
      }
    }

    // No-history opening (no warm-up given): diversify across everything
    // first, like buy-and-hold, then let rotation take over as bars land.
    const maxBarsSeen = Math.max(...signals.map((s) => s.barsSeen));
    if (barIndex === 0 && maxBarsSeen <= 1 && state.positions.size === 0) {
      const each = Math.min(WEIGHT_CAP, 0.92 / signals.length);
      let budget = state.cash;
      for (const sig of signals) {
        if (orders.length >= maxOrders) break;
        let amount = BigInt(Math.floor(equity * each));
        if (amount > budget) amount = budget;
        amount = shrinkForImpact(state, sig.symbol, amount);
        const room = state.weightRoom(sig.symbol);
        if (amount > room) amount = room;
        if (amount < minTrade) continue;
        orders.push({ side: 'buy', symbol: sig.symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        budget -= amount;
      }
      return orders;
    }

    // Regime + portfolio drawdown guard: halve exposure deep in a hole so
    // the 25% max-drawdown guardrail is never in danger.
    let exposure = targetExposure(signals);
    const drawdown = peakEquity > 0 ? equity / peakEquity - 1 : 0;
    if (drawdown < -0.14) exposure = Math.min(exposure, 0.3);
    else if (drawdown < -0.09) exposure *= 0.6;

    // Endgame: stop opening fresh risk in the last bars; positions are
    // flattened at the final close anyway, and a late entry only pays fees.
    const endgame = barIndex >= SCORED_BARS - 4 && barIndex < SCORED_BARS;
    if (endgame) exposure *= 0.55;

    const targets = targetWeights(signals, exposure);

    // ---- exits first: stops, trailing, dropped names, big overweights.
    const selling = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pos.qty === 0n) continue;
      const value = state.value(symbol, pos.qty);
      const valueNum = Number(value);
      const costNum = Number(pos.cost);
      const gain = costNum > 0 ? valueNum / costNum - 1 : 0;
      const sig = bySymbol.get(symbol);
      const close = history.get(symbol)?.closes.at(-1) ?? 0;
      const peak = peakWhileHeld.get(symbol) ?? close;
      // Cost-implied entry price, to express the peak as a gain.
      const entryPrice = gain > -1 && close > 0 ? close / (1 + gain) : close;
      const peakGain = entryPrice > 0 ? peak / entryPrice - 1 : 0;
      const heldBars = barIndex - (enteredAt.get(symbol) ?? barIndex);
      const target = targets.get(symbol) ?? 0;
      const weight = valueNum / equity;

      let sellFraction = 0;
      if (gain <= STOP_LOSS) sellFraction = 1;
      else if (peakGain >= TRAIL_ARM && close < peak * (1 - TRAIL_GIVEBACK) && (sig === undefined || sig.r3 < 0)) {
        sellFraction = 1;
      } else if (target === 0 && sig !== undefined && (sig.score < -0.8 || sig.r6 < -0.03)) {
        sellFraction = 1; // clearly broken, do not wait out the min-hold
      } else if (target === 0 && heldBars >= MIN_HOLD) sellFraction = 1;
      else if (heldBars >= 8 && gain < 0 && sig !== undefined && sig.score < 0) {
        sellFraction = 1; // dead money: a week of bars, still red, no trend
      } else if (weight > target + BAND && heldBars >= 3) {
        // Trim a big overweight toward target (also starts the exit of a
        // dropped name still inside its min-hold).
        sellFraction = Math.min(1, (weight - target) / weight);
      }
      if (sellFraction <= 0) continue;
      let qty = sellFraction >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.round(sellFraction * 10000))) / 10000n;
      if (qty <= 0n) continue;
      // Skip dust trims; a full exit is always worth doing.
      if (sellFraction < 0.999 && state.value(symbol, qty) < minTrade) continue;
      qty = qty > pos.qty ? pos.qty : qty;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      selling.add(symbol);
      if (sellFraction >= 0.999) soldAt.set(symbol, barIndex);
    }

    // ---- entries / top-ups toward target weights, strongest first.
    // New names are only opened on a 3-bar cadence (or immediately when
    // mostly in cash): hourly rank flips are noise, and every flip pays
    // fee + impact on both legs. Exits above still run every bar.
    const mostlyCash = Number(state.cash) / equity > 0.55;
    if (!endgame && (barIndex % 3 === 0 || mostlyCash)) {
      const rankedTargets = [...targets.entries()].sort((a, b) => {
        const sa = bySymbol.get(a[0])?.score ?? 0;
        const sb = bySymbol.get(b[0])?.score ?? 0;
        return sb - sa || (a[0] < b[0] ? -1 : 1);
      });
      let budget = state.cash - BigInt(Math.floor(equity * 0.03)); // cash reserve
      if (budget < 0n) budget = 0n;
      let openCount = [...state.positions.values()].filter((p) => p.qty > 0n).length;
      for (const [symbol, target] of rankedTargets) {
        if (orders.length >= maxOrders || budget < minTrade) break;
        if (selling.has(symbol)) continue;
        if ((rejectCooldownUntil.get(symbol) ?? -1) > state.seq) continue;
        const sold = soldAt.get(symbol);
        const sig = bySymbol.get(symbol)!;
        // Avoid whipsaw: a name just exited needs to be clearly strongest
        // again before we pay fees to re-enter it.
        if (sold !== undefined && barIndex - sold < 6 && sig.score < 1.5) continue;
        const pos = state.positions.get(symbol);
        const current = pos === undefined ? 0 : Number(state.value(symbol, pos.qty)) / equity;
        const gap = target - current;
        if (gap < BAND && pos !== undefined) continue;
        if (pos === undefined && gap < 0.05) continue; // no stub positions
        if (pos === undefined && openCount >= state.hello.caps.max_open_positions) continue;
        let amount = BigInt(Math.floor(equity * gap));
        if (amount > budget) amount = budget;
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        amount = shrinkForImpact(state, symbol, amount);
        if (amount < minTrade) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        budget -= amount;
        if (pos === undefined) openCount++;
      }
    }

    // ---- minimum-trades insurance: if the tape has been so flat that we
    // are drifting toward the 8-trade guardrail, do one small rotation
    // between held names (trim the most overweight, it rebalances later).
    const tradesProjectedLow =
      (barIndex >= 30 && filledTrades + orders.length < 6) ||
      (barIndex >= 48 && filledTrades + orders.length < 9) ||
      (barIndex >= 60 && filledTrades + orders.length < 10);
    if (tradesProjectedLow && orders.length < maxOrders && !endgame) {
      let bestSymbol: string | null = null;
      let bestValue = 0n;
      for (const [symbol, pos] of state.positions) {
        if (selling.has(symbol) || pos.qty === 0n) continue;
        if (orders.some((o) => o.symbol === symbol)) continue; // never buy+sell same name in one reply
        const v = state.value(symbol, pos.qty);
        if (v > bestValue) {
          bestValue = v;
          bestSymbol = symbol;
        }
      }
      if (bestSymbol !== null) {
        const pos = state.positions.get(bestSymbol)!;
        const qty = pos.qty / 5n; // trim 20%
        if (qty > 0n && state.value(bestSymbol, qty) >= minTrade) {
          orders.push({ side: 'sell', symbol: bestSymbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }

    return orders.slice(0, maxOrders);
  },
});
