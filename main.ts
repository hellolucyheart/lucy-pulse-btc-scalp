// Lucy Pulse — a two-gear bot for the cbBTC 1-minute scalp race.
//
// The race window is only 240 bars but the guardrail demands at least 20
// filled orders there, while the dev gate demands a positive net PnL on
// 1,440 bars. One gear cannot do both jobs, so the bot runs two:
//
// RIDE — the money gear. When EMA(12) crosses above EMA(48) it buys 70%
//   of cash and lets the move run: a 1.2% take-profit, a 0.6% stop-loss, a
//   180-bar cap, and a 0.20% trailing stop armed at +0.30%. On a trail hit
//   it banks only half the position (when the position is worth over $300)
//   and keeps the rest riding under a reset peak, so one trend pays several
//   fills instead of one.
//
// TICK — the count gear. While flat it buys a minimum-size $100 slice on a
//   two-bar momentum pulse (two consecutive up closes, any trend) or, in a
//   confirmed uptrend, on a shallow pullback (20-bar z-score in [-1.6,-0.3]
//   or a 3-bar dip of 0.05-0.25%), both gated by RSI(9) in [30,65]. A tick
//   exits fast: 0.15% take-profit, 0.10% stop-loss, 6-bar cap. If the bot
//   has sat flat for 20 bars it also takes a washout dip (3-bar drop of
//   0.25%+ that already bounces on the last bar) so the order count survives
//   dead markets. Ticks cost roughly the fee floor each; rides pay for them.
//
// Everything is a pure function of the bars seen so far — no clock, no
// randomness, no files, no network — so two runs on the same bars send the
// same orders. Exits compare integer quote units, exactly as the harness
// books them; indicators run in float64 exactly as the house baselines do.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 100;
const COOLDOWN = 2;
const TICK_USD = 100_000_000n; // $100 in micro-USDC (the minimum notional)
const PARTIAL_MIN_VALUE = 300_000_000n; // only bank half when worth over $300

/** Per-position exit profile, set when the buy is decided. */
interface Profile {
  kind: 'ride' | 'tick';
  /** Take-profit in bps over cost. */
  tpBps: bigint;
  /** Stop-loss in bps under cost. */
  slBps: bigint;
  timeStop: number;
  /** Trailing stop in bps of the peak value; 0 disables it. */
  trailBps: bigint;
  /** Arm the trail once the peak reaches cost + armBps. */
  trailArmBps: bigint;
  /** Fraction of the position a trail exit banks (1 = all of it). */
  trailBankBps: bigint;
}

const PROFILE_RIDE: Profile = {
  kind: 'ride', tpBps: 120n, slBps: 60n, timeStop: 180,
  trailBps: 20n, trailArmBps: 30n, trailBankBps: 5000n,
};
const PROFILE_TICK: Profile = {
  kind: 'tick', tpBps: 15n, slBps: 10n, timeStop: 6,
  trailBps: 0n, trailArmBps: 0n, trailBankBps: 10000n,
};

interface Series {
  closes: number[];
  emaF: number | null;
  emaS: number | null;
  emaFPrev: number | null;
  emaSPrev: number | null;
  avgGain: number | null;
  avgLoss: number | null;
  prevClose: number | null;
  rsi: number | null;
}

interface Open {
  profile: Profile;
  /** Bar index the buy fills on (decision bar + 1). */
  entryBar: number;
  /** Peak position value in quote units since entry. */
  peak: bigint;
  /** Reset the peak to the current value on the next batch (after a partial). */
  peakReset: boolean;
  /** What the last decision for this symbol was, for fill reconciliation. */
  lastDecision: 'buy' | 'sell' | 'partial';
}

const series = new Map<string, Series>();
const open = new Map<string, Open>();
const coolUntil = new Map<string, number>();
const flatSince = new Map<string, number>();
const warmF: number[] = [];
const warmS: number[] = [];

function emaStep(prev: number | null, close: number, span: number, w: number[]): number | null {
  if (prev !== null) return prev + (2 / (span + 1)) * (close - prev);
  w.push(close);
  if (w.length === span) return w.reduce((a, x) => a + x, 0) / span;
  return null;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      closes: [], emaF: null, emaS: null, emaFPrev: null, emaSPrev: null,
      avgGain: null, avgLoss: null, prevClose: null, rsi: null,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  s.emaFPrev = s.emaF;
  s.emaSPrev = s.emaS;
  s.emaF = emaStep(s.emaF, c, 12, warmF);
  s.emaS = emaStep(s.emaS, c, 48, warmS);
  if (s.prevClose !== null) {
    const delta = c - s.prevClose;
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    if (s.avgGain === null || s.avgLoss === null) {
      s.avgGain = gain / 9;
      s.avgLoss = loss / 9;
    } else {
      s.avgGain = (s.avgGain * 8 + gain) / 9;
      s.avgLoss = (s.avgLoss * 8 + loss) / 9;
    }
    s.rsi = s.avgLoss === 0 ? 100 : 100 - 100 / (1 + s.avgGain / s.avgLoss);
  }
  s.prevClose = c;
  s.closes.push(c);
  if (s.closes.length > 21) s.closes.shift();
  return s;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    const barIndex = state.seq - state.warmupBars;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const bps = 10_000n;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const held = state.positions.get(symbol);
      const close = Number(state.close(symbol)!);
      const meta = open.get(symbol);

      // Reconcile the local record with the harness account.
      if (meta !== undefined && held === undefined) {
        if (meta.lastDecision === 'buy') {
          // The buy was rejected: drop the stale record, no cooldown.
          open.delete(symbol);
        } else {
          // The position closed on this batch: flat from here.
          flatSince.set(symbol, barIndex);
          coolUntil.set(symbol, barIndex + COOLDOWN);
          open.delete(symbol);
        }
        continue;
      }

      if (held !== undefined) {
        let m = meta;
        if (m === undefined) {
          // A position this code did not open (cannot happen in a fresh
          // run); guard with the safest profile.
          m = { profile: PROFILE_TICK, entryBar: barIndex, peak: 0n, peakReset: false, lastDecision: 'buy' };
          open.set(symbol, m);
        }
        const value = state.value(symbol, held.qty);
        if (m.peakReset) {
          m.peak = value;
          m.peakReset = false;
        }
        if (value > m.peak) m.peak = value;
        const p = m.profile;
        const cost = held.cost;
        const heldFor = barIndex - m.entryBar;
        let exit = false;
        let partial = false;
        if (value * bps >= cost * (bps + p.tpBps)) exit = true;
        else if (value * bps <= cost * (bps - p.slBps)) exit = true;
        else if (heldFor >= p.timeStop) exit = true;
        else if (p.trailBps > 0n && m.peak * bps >= cost * (bps + p.trailArmBps)
          && value * bps <= m.peak * (bps - p.trailBps)) {
          exit = true;
          partial = value > PARTIAL_MIN_VALUE && p.trailBankBps < 10000n;
        }
        if (exit) {
          const qty = partial ? (held.qty * p.trailBankBps) / 10000n : held.qty;
          if (qty > 0n && (!partial || state.value(symbol, qty) >= minNotional)) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            if (partial) {
              m.lastDecision = 'partial';
              m.peakReset = true;
            } else {
              m.lastDecision = 'sell';
            }
          }
        }
        continue;
      }

      // Flat: entries.
      if (barIndex < (coolUntil.get(symbol) ?? -1)) continue;
      if (orders.length >= caps.max_orders_per_bar) continue;
      if (state.positions.size >= caps.max_open_positions) continue;
      if (s.closes.length < 21 || s.emaF === null || s.emaS === null || s.rsi === null) continue;

      const n = s.closes.length;
      const c0 = s.closes[n - 1];
      const c1 = s.closes[n - 2];
      const c2 = s.closes[n - 3];
      const c3 = s.closes[n - 4];
      const mom2 = c0 > c1 && c1 > c2;
      const dip3 = c0 / c3 - 1;
      const up = s.emaF > s.emaS && close > s.emaS;
      const w20 = s.closes.slice(n - 20);
      const mean20 = w20.reduce((a, x) => a + x, 0) / 20;
      const var20 = w20.reduce((a, x) => a + (x - mean20) * (x - mean20), 0) / 20;
      const sdFrac = Math.sqrt(var20) / mean20;
      const z = sdFrac > 0 ? (c0 - mean20) / (sdFrac * c0) : 0;
      const rsiOk = s.rsi >= 30 && s.rsi <= 65;

      // RIDE entry: fast EMA crosses above slow EMA.
      if (s.emaFPrev !== null && s.emaSPrev !== null
        && s.emaF > s.emaS && s.emaFPrev <= s.emaSPrev) {
        const stake = (state.cash * 70n) / 100n;
        if (stake >= minNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
          open.set(symbol, { profile: PROFILE_RIDE, entryBar: barIndex + 1, peak: 0n, peakReset: false, lastDecision: 'buy' });
        }
        continue;
      }

      // TICK entry: momentum pulse, uptrend pullback, or washout fallback.
      const dipOk = (z >= -1.6 && z <= -0.3) || (dip3 <= -0.0005 && dip3 >= -0.0025);
      const flatFor = barIndex - (flatSince.get(symbol) ?? 0);
      const washout = flatFor >= 20 && dip3 <= -0.0025 && c0 > c1;
      if (((mom2 || (up && dipOk)) && rsiOk) || washout) {
        const stake = TICK_USD > state.cash ? state.cash : TICK_USD;
        if (stake >= minNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
          open.set(symbol, { profile: PROFILE_TICK, entryBar: barIndex + 1, peak: 0n, peakReset: false, lastDecision: 'buy' });
        }
      }
    }
    return orders;
  },
});
