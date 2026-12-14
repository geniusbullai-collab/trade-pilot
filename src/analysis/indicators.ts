// Technical indicators on price bars. Plain functions, no dependencies, unit-tested.

import type { Bar } from "../ibkr/market";

export function sma(values: number[], n: number): number {
  if (values.length < n) return NaN;
  let s = 0;
  for (let i = values.length - n; i < values.length; i++) s += values[i];
  return s / n;
}

export function emaSeries(values: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  let prev = NaN;
  values.forEach((v, i) => {
    if (i === 0) prev = v;
    else prev = v * k + prev * (1 - k);
    out.push(prev);
  });
  return out;
}

export function ema(values: number[], n: number): number {
  if (values.length < 2) return NaN;
  return emaSeries(values, n).at(-1)!;
}

/** Wilder's RSI. */
export function rsi(values: number[], n = 14): number {
  if (values.length <= n) return NaN;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  for (let i = n + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Average true range (Wilder). */
export function atr(bars: Bar[], n = 14): number {
  if (bars.length <= n) return NaN;
  const tr: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    const pc = bars[i - 1].c;
    tr.push(Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc)));
  }
  let a = tr.slice(0, n).reduce((s, x) => s + x, 0) / n;
  for (let i = n; i < tr.length; i++) a = (a * (n - 1) + tr[i]) / n;
  return a;
}

/** MACD histogram (12, 26, 9). */
export function macdHist(values: number[]): number {
  if (values.length < 35) return NaN;
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);
  const line = fast.map((f, i) => f - slow[i]);
  const signal = emaSeries(line, 9);
  return line.at(-1)! - signal.at(-1)!;
}

/** New York calendar date of a timestamp, "YYYY-MM-DD". */
export function nyDate(t: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
}

/** Bars of the most recent session in a list of intraday bars. */
export function lastSession(bars: Bar[]): Bar[] {
  if (!bars.length) return [];
  const day = nyDate(bars.at(-1)!.t);
  return bars.filter((b) => nyDate(b.t) === day);
}

/** Session VWAP from intraday bars of one session. */
export function vwap(session: Bar[]): number {
  let pv = 0;
  let v = 0;
  for (const b of session) {
    const typical = (b.h + b.l + b.c) / 3;
    pv += typical * b.v;
    v += b.v;
  }
  return v > 0 ? pv / v : session.at(-1)?.c ?? NaN;
}

/** Swing highs and lows (a bar higher/lower than `w` bars each side), newest last. */
export function swings(bars: Bar[], w = 3): { highs: number[]; lows: number[] } {
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = w; i < bars.length - w; i++) {
    const win = bars.slice(i - w, i + w + 1);
    if (win.every((b) => b.h <= bars[i].h)) highs.push(bars[i].h);
    if (win.every((b) => b.l >= bars[i].l)) lows.push(bars[i].l);
  }
  return { highs, lows };
}

/** Nearest swing level above and below the price, from the last ~6 months of daily bars. */
export function supportResistance(daily: Bar[], price: number): { support: number; resistance: number } {
  const recent = daily.slice(-130);
  const { highs, lows } = swings(recent, 3);
  const levels = [...highs, ...lows];
  const above = levels.filter((x) => x > price * 1.002).sort((a, b) => a - b)[0];
  const below = levels.filter((x) => x < price * 0.998).sort((a, b) => b - a)[0];
  const hi = Math.max(...recent.map((b) => b.h));
  const lo = Math.min(...recent.map((b) => b.l));
  return { support: below ?? lo, resistance: above ?? hi };
}

export const round = (x: number, d = 2) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : NaN);
