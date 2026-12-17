// The market scan: market regime, a universe of liquid names (core list + IBKR's live scanners), KPIs for the
// most active, and a rule score that ranks them before Claude reads the best ten.

import type { Bar, Market, Quote } from "../ibkr/market";
import { IbkrError } from "../ibkr/client";
import { atr, nyDate } from "./indicators";
import { computeKpis, type Kpis } from "./kpis";
import { RISK, type MarketView, type TradeRequest } from "../types";
import { marketStatusText, nyClock } from "../market-hours";

export const INDEXES = ["SPY", "QQQ", "IWM"];
export const SECTORS: Record<string, string> = {
  XLK: "Tech",
  XLC: "Communication",
  XLY: "Consumer disc.",
  XLF: "Financials",
  XLV: "Health care",
  XLI: "Industrials",
  XLE: "Energy",
  XLP: "Staples",
  XLU: "Utilities",
  XLB: "Materials",
  XLRE: "Real estate",
  SMH: "Semis",
};
const CORE_STOCKS = [
  "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA", "AVGO", "AMD", "NFLX", "JPM", "V", "MA", "UNH", "LLY", "COST", "WMT", "XOM",
  "ORCL", "CRM", "ADBE", "INTC", "MU", "QCOM", "BA", "CAT", "GS", "BAC", "DIS", "NKE", "PLTR", "UBER", "SHOP", "COIN", "PANW", "CRWD",
];
const CORE_ETFS = ["SPY", "QQQ", "IWM", "DIA", "SMH", "XLK", "XLF", "XLE", "XLV", "XLI", "XLY", "GLD", "TLT"];
const SCANS = ["TOP_PERC_GAIN", "TOP_PERC_LOSE", "MOST_ACTIVE", "HOT_BY_VOLUME"];

/** Today's daily charts by symbol. IBKR limits history requests, and between two scans only the last bar changes. */
const dailyToday = new Map<string, { day: string; bars: Bar[] }>();
async function dailyBars(m: Market, q: Quote): Promise<Bar[]> {
  const day = nyClock().date;
  const hit = dailyToday.get(q.symbol);
  if (hit?.day === day) {
    const last = hit.bars.at(-1)!;
    return [...hit.bars.slice(0, -1), { ...last, c: q.last, h: Math.max(last.h, q.last, q.high || 0), l: Math.min(last.l, q.last, q.low || Infinity) }];
  }
  const bars = await m.bars(q.symbol, "1y", "1d");
  if (bars.length && nyDate(bars.at(-1)!.t) === day) dailyToday.set(q.symbol, { day, bars });
  return bars;
}

/** Clearly too volatile for this level, from the yearly volatility in IBKR's quote (a daily ATR% is about a fifteenth of it).
 *  Only the clear cases: names near the line still get their chart checked. */
export const clearlyWild = (q: Quote, maxAtrPct: number): boolean => q.histVol > maxAtrPct * 17;

export type Candidate = Kpis & { ruleScore: number; direction: "long" | "short"; tags: string[] };

async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}

export async function kpisFor(m: Market, symbol: string, q?: Quote, intraday: "5d" | "2d" = "5d"): Promise<Kpis> {
  const [daily, five] = await Promise.all([m.bars(symbol, "1y", "1d"), m.bars(symbol, intraday, "5min")]);
  if (daily.length < 60) throw new Error(`${symbol}: not enough daily history`);
  return computeKpis(symbol, daily, five, q);
}

/** Rule score 0-100 for a long or a short, with the reasons that earned it. */
export function ruleScore(k: Kpis, dir: "long" | "short", spy?: Kpis): { score: number; tags: string[] } {
  const s = dir === "long" ? 1 : -1;
  let score = 0;
  const tags: string[] = [];
  const add = (pts: number, tag: string) => {
    score += pts;
    tags.push(tag);
  };
  if ((dir === "long" && k.trend1d === "up") || (dir === "short" && k.trend1d === "down")) add(20, `daily trend ${k.trend1d}`);
  if (Number.isFinite(k.sma200) && s * (k.price - k.sma200) > 0) add(10, dir === "long" ? "above 200-day" : "below 200-day");
  if (s * k.emaTrend5mPct > 0) add(10, "5-min trend agrees");
  if (s * k.vwapDistPct > 0) add(10, dir === "long" ? "above VWAP" : "below VWAP");
  const r = k.rsi1d;
  if (dir === "long" ? r >= 45 && r <= 68 : r >= 32 && r <= 55) add(10, `RSI ${r} has room`);
  if (dir === "long" ? r > 75 : r < 25) add(-12, `RSI ${r} stretched`);
  if (k.relVolume >= 1.5) add(15, `volume ${k.relVolume}x`);
  else if (k.relVolume >= 1) add(7, `volume ${k.relVolume}x`);
  const room = dir === "long" ? k.distResistancePct : k.distSupportPct;
  if (room >= 1.5 * k.atrPct) add(15, "room to run");
  else if (room >= k.atrPct) add(7, "some room");
  if (s * k.macdHist1d > 0) add(5, "MACD agrees");
  if (spy && s * spy.changePct > 0 && s * k.changePct > 0) add(5, "with the market");
  return { score: Math.max(0, Math.min(100, score)), tags };
}

export function moodOf(spy?: Kpis, qqq?: Kpis): MarketView["mood"] {
  if (!spy) return "neutral";
  let pts = 0;
  for (const k of [spy, qqq].filter(Boolean) as Kpis[]) {
    pts += k.trend1d === "up" ? 1 : k.trend1d === "down" ? -1 : 0;
    pts += k.price > k.sma200 ? 1 : -1;
    pts += k.vwapDistPct > 0 ? 0.5 : -0.5;
  }
  return pts >= 2 ? "risk-on" : pts <= -2 ? "risk-off" : "neutral";
}

/** How the session itself is going, whatever the longer trend says. */
export function sessionOf(spy?: Kpis, qqq?: Kpis): NonNullable<MarketView["session"]> {
  const ks = [spy, qqq].filter(Boolean) as Kpis[];
  if (!ks.length) return "mixed";
  const all = (f: (k: Kpis) => boolean) => ks.every(f);
  if (all((k) => k.changePct > 0.25 && k.vwapDistPct > 0)) return "rising";
  if (all((k) => k.changePct < -0.25 && k.vwapDistPct < 0)) return "falling";
  return "mixed";
}

export interface ScanResult {
  market: MarketView;
  candidates: Candidate[];
  scanned: number;
  missed: string[]; // names IBKR gave no chart for, so they could not be judged
  tooDear: number; // names skipped because one share costs more than the budget
}

export async function scanMarket(m: Market, req: TradeRequest, progress: (note: string) => Promise<void>): Promise<ScanResult> {
  const p = RISK[req.risk];

  await progress("Reading the indexes and sectors");
  const sectorQuotes = await m.quotes([...INDEXES, ...Object.keys(SECTORS)]);
  const [spy, qqq, iwm] = await Promise.all(INDEXES.map((s) => kpisFor(m, s, sectorQuotes[s]).catch(() => undefined)));
  const sectors = Object.entries(SECTORS)
    .map(([symbol, name]) => ({ symbol, name, changePct: sectorQuotes[symbol]?.changePct ?? 0 }))
    .sort((a, b) => b.changePct - a.changePct);

  await progress("Running IBKR's market scanners");
  const universe = new Set<string>([...CORE_ETFS, ...CORE_STOCKS]);
  if (p.allowScanners) {
    for (const scan of SCANS) for (const s of (await m.scanner(scan, p.minPrice)).slice(0, 25)) universe.add(s);
  }

  await progress(`Pricing ${universe.size} names`);
  const quotes = await m.quotes([...universe]);
  // Stocks are bought in whole shares: a name that costs more than the budget can never be traded.
  const affordable = (q: Quote) => req.instruments !== "stocks" || q.last <= req.budget;
  const tooDear = Object.values(quotes).filter((q) => q.last >= p.minPrice && !affordable(q)).length;
  const liquid = Object.values(quotes).filter((q) => affordable(q) && q.last >= p.minPrice && (q.avgVolume === 0 || q.avgVolume * q.last >= p.minDollarVolM * 1e6 * 0.5));
  // Most "in play" first: big moves and heavy volume against normal.
  const inPlay = (q: Quote) => Math.abs(q.changePct) + (q.avgVolume > 0 ? Math.min(4, q.volume / q.avgVolume) : 0);
  // The movers from IBKR's scanners, plus the liveliest of the core list, so the AI always has well-known names too.
  const core = new Set([...CORE_ETFS, ...CORE_STOCKS]);
  const ranked = liquid.filter((q) => !INDEXES.includes(q.symbol) || req.risk === "low").sort((a, b) => inPlay(b) - inPlay(a));

  // Daily charts first: a name too wild (or too thin) for this risk level must not take a place from one that fits.
  await progress("Checking which names fit this risk level");
  const missed = new Set<string>();
  const load = async <T>(symbol: string, fn: () => Promise<T>): Promise<T | undefined> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof IbkrError && attempt === 0) continue;
        missed.add(symbol);
        console.error(`scan ${symbol}`, (e as Error).message);
        return undefined;
      }
    }
  };
  const fits = async (q: Quote): Promise<Bar[] | undefined> => {
    const daily = await load(q.symbol, () => dailyBars(m, q));
    if (!daily || daily.length < 60) return undefined; // recent listings have no usable history
    const atrPct = (atr(daily, 14) / q.last) * 100;
    const turnover = daily.slice(-20).reduce((s, b) => s + b.c * b.v, 0) / 20 / 1e6;
    return atrPct <= p.maxAtrPct && atrPct >= p.minAtrPct && !(turnover > 0 && turnover < p.minDollarVolM) ? daily : undefined;
  };
  const take = async (list: Quote[], want: number) => {
    const out: { q: Quote; daily: Bar[] }[] = [];
    for (let i = 0; i < list.length && out.length < want; i += 4) {
      const batch = list.slice(i, i + 4);
      const days = await Promise.all(batch.map(fits));
      batch.forEach((q, j) => days[j] && out.push({ q, daily: days[j]! }));
    }
    return out.slice(0, want);
  };
  const movers = await take(ranked.filter((q) => !core.has(q.symbol) && !clearlyWild(q, p.maxAtrPct)).slice(0, 18), 8);
  const shortlist = [...movers, ...(await take(ranked.filter((q) => core.has(q.symbol) && !clearlyWild(q, p.maxAtrPct)), 20 - movers.length))];

  await progress(`Charting the ${shortlist.length} most active that fit (5-minute)`);
  const kp = await mapLimit(shortlist, 4, async ({ q, daily }) => {
    const five = await load(q.symbol, () => m.bars(q.symbol, "5d", "5min"));
    return five && computeKpis(q.symbol, daily, five, q);
  });
  const candidates: Candidate[] = [];
  for (const k of kp) {
    if (!k || !Number.isFinite(k.price)) continue;
    const long = ruleScore(k, "long", spy);
    const short = p.allowShort || req.instruments !== "stocks" ? ruleScore(k, "short", spy) : { score: -1, tags: [] };
    const best = short.score > long.score ? { ...short, direction: "short" as const } : { ...long, direction: "long" as const };
    candidates.push({ ...k, ruleScore: best.score, direction: best.direction, tags: best.tags });
  }
  candidates.sort((a, b) => b.ruleScore - a.ruleScore);
  await m.releaseLines();

  return {
    scanned: universe.size,
    missed: [...missed],
    tooDear,
    candidates: candidates.slice(0, 10),
    market: { at: new Date().toISOString(), status: marketStatusText(), spy, qqq, iwm, sectors, mood: moodOf(spy, qqq), session: sessionOf(spy, qqq), brief: "", headlines: [] },
  };
}
