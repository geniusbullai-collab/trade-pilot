// The KPI sheet for one symbol (what the screen ranks and Claude reads), and the live values that trade-plan
// conditions are checked against every minute.

import type { Bar, Quote } from "../ibkr/market";
import { atr, ema, lastSession, macdHist, nyDate, round, rsi, sma, supportResistance, vwap } from "./indicators";
import { sessionPosition } from "../market-hours";

export interface Kpis {
  symbol: string;
  price: number;
  changePct: number;
  gapPct: number;
  vwap: number;
  vwapDistPct: number;
  rsi5m: number;
  rsi1d: number;
  emaTrend5mPct: number;
  sma20: number;
  sma50: number;
  sma200: number;
  trend1d: "up" | "down" | "sideways";
  atr1d: number;
  atrPct: number;
  relVolume: number;
  macdHist1d: number;
  support: number;
  resistance: number;
  distSupportPct: number;
  distResistancePct: number;
  dayHigh: number;
  dayLow: number;
  dayRangePos: number;
  high52: number;
  low52: number;
  distHigh52Pct: number;
  avgDollarVolM: number;
  marketCapB: number;
  pe: number;
  ret5dPct: number;
  ret20dPct: number;
}

/** Today's volume so far against the average of the same stretch of earlier sessions. */
export function relativeVolume(intraday: Bar[]): number {
  if (!intraday.length) return NaN;
  const days = new Map<string, Bar[]>();
  for (const b of intraday) {
    const d = nyDate(b.t);
    if (!days.has(d)) days.set(d, []);
    days.get(d)!.push(b);
  }
  const list = [...days.values()];
  const today = list.at(-1)!;
  const n = today.length;
  const prev = list.slice(0, -1).filter((d) => d.length >= n);
  if (!prev.length) return NaN;
  const cum = (bars: Bar[]) => bars.slice(0, n).reduce((s, b) => s + b.v, 0);
  const avg = prev.reduce((s, d) => s + cum(d), 0) / prev.length;
  return avg > 0 ? cum(today) / avg : NaN;
}

export function computeKpis(symbol: string, daily: Bar[], intraday: Bar[], q?: Quote): Kpis {
  const closes = daily.map((b) => b.c);
  const session = lastSession(intraday);
  const price = q?.last || session.at(-1)?.c || closes.at(-1) || NaN;
  const prevClose = q?.priorClose || (session.length && daily.length >= 2 && nyDate(daily.at(-1)!.t) === nyDate(session[0].t) ? daily.at(-2)!.c : daily.at(-1)?.c) || NaN;
  const dayOpen = session[0]?.o ?? q?.open ?? NaN;
  const dayHigh = Math.max(...session.map((b) => b.h), q?.high || -Infinity);
  const dayLow = Math.min(...session.map((b) => b.l), q?.low || Infinity);
  const vw = vwap(session);
  const i5 = intraday.map((b) => b.c);
  const e9 = ema(i5, 9);
  const e21 = ema(i5, 21);
  const s20 = sma(closes, 20);
  const s50 = sma(closes, 50);
  const s200 = sma(closes, 200);
  const a = atr(daily, 14);
  const { support, resistance } = supportResistance(daily, price);
  const trend1d = price > s50 && s20 > s50 ? "up" : price < s50 && s20 < s50 ? "down" : "sideways";
  const dollarVol = daily.slice(-20).reduce((s, b) => s + b.c * b.v, 0) / Math.max(1, Math.min(20, daily.length));
  const high52 = q?.high52 || Math.max(...daily.slice(-252).map((b) => b.h));
  const low52 = q?.low52 || Math.min(...daily.slice(-252).map((b) => b.l));
  const ret = (n: number) => (closes.length > n ? (price / closes[closes.length - 1 - n] - 1) * 100 : NaN);
  return {
    symbol,
    price: round(price),
    changePct: round(((price - prevClose) / prevClose) * 100),
    gapPct: round(((dayOpen - prevClose) / prevClose) * 100),
    vwap: round(vw),
    vwapDistPct: round(((price - vw) / vw) * 100),
    rsi5m: round(rsi(i5, 14), 1),
    rsi1d: round(rsi([...closes.slice(0, -1), price], 14), 1),
    emaTrend5mPct: round(((e9 - e21) / price) * 100, 3),
    sma20: round(s20),
    sma50: round(s50),
    sma200: round(s200),
    trend1d,
    atr1d: round(a),
    atrPct: round((a / price) * 100),
    relVolume: round(relativeVolume(intraday)),
    macdHist1d: round(macdHist(closes), 3),
    support: round(support),
    resistance: round(resistance),
    distSupportPct: round(((price - support) / price) * 100),
    distResistancePct: round(((resistance - price) / price) * 100),
    dayHigh: round(dayHigh),
    dayLow: round(dayLow),
    dayRangePos: round(dayHigh > dayLow ? (price - dayLow) / (dayHigh - dayLow) : 0.5),
    high52: round(high52),
    low52: round(low52),
    distHigh52Pct: round(((high52 - price) / price) * 100),
    avgDollarVolM: round(dollarVol / 1e6, 1),
    marketCapB: round((q?.marketCap ?? 0) / 1e9, 1),
    pe: round(q?.pe ?? NaN, 1),
    ret5dPct: round(ret(5)),
    ret20dPct: round(ret(20)),
  };
}

// ---- live conditions -----------------------------------------------------------------------------------------------

export const LIVE_KPIS = [
  "price",
  "change_pct",
  "vwap_dist_pct",
  "rsi14_5m",
  "rsi14_1d",
  "ema_trend_5m_pct",
  "rel_volume",
  "day_range_pos",
  "spy_change_pct",
  "spy_vwap_dist_pct",
  "minutes_since_open",
  "minutes_to_close",
] as const;
export type LiveKpi = (typeof LIVE_KPIS)[number];

export const LIVE_KPI_HELP: Record<LiveKpi, string> = {
  price: "last price of the symbol ($)",
  change_pct: "% change vs previous close",
  vwap_dist_pct: "% distance of price above (+) or below (-) today's VWAP",
  rsi14_5m: "RSI(14) on 5-minute bars",
  rsi14_1d: "RSI(14) on daily bars, today's price included",
  ema_trend_5m_pct: "(EMA9 - EMA21) on 5-minute bars as % of price; > 0 means short-term uptrend",
  rel_volume: "today's volume so far vs the average of the same time on earlier days (1.0 = normal)",
  day_range_pos: "where price sits in today's high-low range (0 = low, 1 = high)",
  spy_change_pct: "SPY % change today (market direction)",
  spy_vwap_dist_pct: "SPY % distance from its VWAP",
  minutes_since_open: "minutes since 9:30 am ET",
  minutes_to_close: "minutes until the 4:00 pm ET close",
};

export interface Condition {
  kpi: LiveKpi;
  op: "above" | "below" | "between";
  value: number;
  value2?: number | null;
  label: string;
}

export type LiveValues = Record<LiveKpi, number>;

export function liveValues(k: Kpis, spy: Kpis | undefined, now = Date.now()): LiveValues {
  const s = sessionPosition(now);
  return {
    price: k.price,
    change_pct: k.changePct,
    vwap_dist_pct: k.vwapDistPct,
    rsi14_5m: k.rsi5m,
    rsi14_1d: k.rsi1d,
    ema_trend_5m_pct: k.emaTrend5mPct,
    rel_volume: k.relVolume,
    day_range_pos: k.dayRangePos,
    spy_change_pct: spy?.changePct ?? NaN,
    spy_vwap_dist_pct: spy?.vwapDistPct ?? NaN,
    minutes_since_open: s.sinceOpen,
    minutes_to_close: s.toClose,
  };
}

export function conditionMet(c: Condition, v: LiveValues): boolean | null {
  const x = v[c.kpi];
  if (!Number.isFinite(x)) return null;
  if (c.op === "above") return x > c.value;
  if (c.op === "below") return x < c.value;
  const lo = Math.min(c.value, c.value2 ?? c.value);
  const hi = Math.max(c.value, c.value2 ?? c.value);
  return x >= lo && x <= hi;
}
