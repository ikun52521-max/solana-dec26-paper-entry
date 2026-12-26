// Solana 1H Bar Paper Sprint (Dec 26): cross-sectional momentum with a
// volatility brake. Paper money only; deterministic, no clock, no random.
//
// Idea: every four hourly bars, rank the universe by a blend of 4h and 12h
// log returns, penalised by realised hourly volatility over the last day.
// Hold the best three names whose blended score clears a small positive
// bar, sized by score share of a 66% gross budget and capped per name;
// everything else goes to cash. A position that falls 7% below its
// average cost is cut at the next bar whatever the ranking says, which
// keeps drawdown contained while the rotation produces trade count.

import { runBars } from './vendor/makefun-bars.ts';

const HISTORY = 30; // closes kept per symbol
const REBALANCE_EVERY = 12; // bars between ranking rounds
const HOLD = 3; // names held at once
const GROSS = 0.45; // fraction of equity deployed when fully invested
const MAX_WEIGHT = 0.2; // per-name cap, inside the 25% house limit
const MIN_SCORE = 0.003; // blended score must clear this to be held
const STOP = -0.07; // cut a position this far below average cost
const SLIPPAGE_BPS = 150;

const closes = new Map<string, number[]>();
let barCount = 0;
let targets = new Map<string, number>(); // symbol -> target weight

function logReturn(series: number[], hours: number): number | null {
  if (series.length <= hours) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - hours];
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(series: number[], hours: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - hours); i < series.length; i++) {
    if (series[i] > 0 && series[i - 1] > 0) {
      rets.push(Math.log(series[i] / series[i - 1]));
    }
  }
  if (rets.length < 4) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance =
    rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function scoreOf(series: number[]): number | null {
  const fast = logReturn(series, 4);
  const slow = logReturn(series, 12);
  if (fast === null || slow === null) return null;
  const vol = hourlyVol(series, 24);
  // Slow trend, discounted when the last four hours already spiked:
  // chasing a vertical hourly move pays the slippage for someone else.
  return (0.75 * slow - 0.35 * fast) / (1 + 40 * vol);
}

await runBars({
  onBatch(state, batch) {
    barCount += 1;
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)));
      if (series.length > HISTORY) series.shift();
      closes.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];

    // Refresh the target book on the rotation clock.
    if (barCount % REBALANCE_EVERY === 0 || targets.size === 0) {
      const ranked: Array<{ symbol: string; score: number }> = [];
      for (const [symbol, series] of closes) {
        const score = scoreOf(series);
        if (score !== null && score > MIN_SCORE) ranked.push({ symbol, score });
      }
      ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
      const picked = ranked.slice(0, HOLD);
      const total = picked.reduce((a, p) => a + p.score, 0);
      targets = new Map(
        picked.map((p) => [
          p.symbol,
          total > 0 ? Math.min(MAX_WEIGHT, (GROSS * p.score) / total) : 0,
        ]),
      );
    }

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: Array<Record<string, unknown>> = [];

    // Sells first: stop-loss cuts, names dropped from the book, trims.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const targetWeight = targets.get(symbol) ?? 0;
      const stopped = cost > 0 && value / cost - 1 <= STOP;
      if (stopped || targetWeight === 0) {
        orders.push({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      } else if (value > targetWeight * equity * 1.25) {
        const excess = value - targetWeight * equity;
        const qty = (pos.qty * BigInt(Math.floor(excess))) / BigInt(Math.floor(value));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }

    // Buys only on rotation bars: topping up every hour just pays fees.
    if (barCount % REBALANCE_EVERY !== 0) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar) as never;
    }
    let cash = Number(state.cash);
    for (const [symbol, weight] of targets) {
      const pos = state.positions.get(symbol);
      const held = pos ? Number(state.value(symbol, pos.qty)) : 0;
      const want = weight * equity - held;
      const spend = Math.min(want, cash * 0.98);
      if (spend > equity * 0.02) {
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        cash -= spend;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar) as never;
  },
});
