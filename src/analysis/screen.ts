// The market scan: market regime, a universe of liquid names (core list + IBKR's live scanners), KPIs for the
// most active, and a rule score that ranks them before Claude reads the best ten.

import type { Market, Quote } from "../ibkr/market";
import { computeKpis, type Kpis } from "./kpis";
import { RISK, type MarketView, type TradeRequest } from "../types";
import { marketStatusText } from "../market-hours";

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

export interface ScanResult {
  market: MarketView;
  candidates: Candidate[];
  scanned: number;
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
  const movers = ranked.filter((q) => !core.has(q.symbol)).slice(0, 14);
  const shortlist = [...movers, ...ranked.filter((q) => core.has(q.symbol)).slice(0, 26 - movers.length)];

  await progress(`Charting the ${shortlist.length} most active (daily + 5-minute)`);
  const kp = await mapLimit(shortlist, 4, (q) => kpisFor(m, q.symbol, q).catch(() => undefined));
  const candidates: Candidate[] = [];
  for (const k of kp) {
    if (!k || !Number.isFinite(k.price)) continue;
    if (k.atrPct > p.maxAtrPct || k.atrPct < p.minAtrPct) continue;
    if (k.avgDollarVolM && k.avgDollarVolM < p.minDollarVolM) continue;
    const long = ruleScore(k, "long", spy);
    const short = p.allowShort || req.instruments !== "stocks" ? ruleScore(k, "short", spy) : { score: -1, tags: [] };
    const best = short.score > long.score ? { ...short, direction: "short" as const } : { ...long, direction: "long" as const };
    candidates.push({ ...k, ruleScore: best.score, direction: best.direction, tags: best.tags });
  }
  candidates.sort((a, b) => b.ruleScore - a.ruleScore);
  await m.releaseLines();

  return {
    scanned: universe.size,
    tooDear,
    candidates: candidates.slice(0, 10),
    market: { at: new Date().toISOString(), status: marketStatusText(), spy, qqq, iwm, sectors, mood: moodOf(spy, qqq), brief: "", headlines: [] },
  };
}
