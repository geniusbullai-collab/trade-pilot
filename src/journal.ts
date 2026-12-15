// The trading journal and cost report for the Admin tab. Pure functions over rows the Desk reads from its database.
// All days are New York calendar days.

import { nyClock } from "./market-hours";
import { nyEpoch } from "./planner";

export type Period = "day" | "week" | "month" | "ytd" | "custom";
export type CostKind = "ai_scan" | "ai_review" | "ai_learning" | "commission";

export interface CostRow {
  at: string;
  kind: CostKind;
  tradeId: string | null;
  usd: number;
  detail: string;
}

/** The few fields of a trade the totals need. */
export interface TradeRow {
  id: string;
  createdAt: string;
  status: string;
  closedAt: string | null;
  pnl: number | null;
  approved: boolean;
  ordered: boolean;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const realDate = (d: string | undefined): d is string => !!d && DATE.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && addDays(d, 0) === d;

/** First and last New York day of a period (week = Monday to today, month and year = to date). */
export function periodDays(period: Period, from?: string, to?: string, now = Date.now()): { from: string; to: string } {
  const c = nyClock(now);
  const today = c.date;
  if (period === "day") return { from: today, to: today };
  if (period === "week") return { from: addDays(today, -((c.weekday + 6) % 7)), to: today };
  if (period === "month") return { from: `${today.slice(0, 7)}-01`, to: today };
  if (period === "ytd") return { from: `${today.slice(0, 4)}-01-01`, to: today };
  if (!realDate(from) || !realDate(to)) throw new Error("Pick a start and an end date.");
  if (from > to) throw new Error("Pick a start date that is before the end date.");
  if (Date.parse(to) - Date.parse(from) > 731 * 86_400_000) throw new Error("Pick a range of two years or less.");
  return { from, to };
}

/** The period as ISO instants: start (inclusive) and end (exclusive). */
export function periodInstants(r: { from: string; to: string }): { start: string; end: string } {
  return { start: new Date(nyEpoch(r.from, 0)).toISOString(), end: new Date(nyEpoch(addDays(r.to, 1), 0)).toISOString() };
}

const r2 = (x: number) => Math.round(x * 100) / 100 || 0;
const dayOf = (iso: string) => nyClock(Date.parse(iso)).date;

export function summarize(trades: TradeRow[], costs: CostRow[], range: { from: string; to: string }) {
  const { start, end } = periodInstants(range);
  const inside = (iso: string | null) => !!iso && iso >= start && iso < end;
  const scans = trades.filter((t) => inside(t.createdAt));
  const closed = trades.filter((t) => t.status === "closed" && inside(t.closedAt) && t.pnl !== null);
  const spent = costs.filter((c) => inside(c.at));
  const pnl = closed.reduce((s, t) => s + t.pnl!, 0);
  const of = (f: (c: CostRow) => boolean) => spent.filter(f).reduce((s, c) => s + c.usd, 0);
  const ai = of((c) => c.kind !== "commission");
  const commission = of((c) => c.kind === "commission");
  const wins = closed.filter((t) => t.pnl! > 0);
  const losses = closed.filter((t) => t.pnl! < 0);
  const sum = (a: TradeRow[]) => a.reduce((s, t) => s + t.pnl!, 0);

  const days = new Map<string, { date: string; pnl: number; ai: number; commission: number; net: number }>();
  const day = (iso: string) => {
    const date = dayOf(iso);
    if (!days.has(date)) days.set(date, { date, pnl: 0, ai: 0, commission: 0, net: 0 });
    return days.get(date)!;
  };
  for (const t of closed) day(t.closedAt!).pnl += t.pnl!;
  for (const c of spent) day(c.at)[c.kind === "commission" ? "commission" : "ai"] += c.usd;
  const byDay = [...days.values()]
    .map((d) => ({ date: d.date, pnl: r2(d.pnl), ai: r2(d.ai), commission: r2(d.commission), net: r2(d.pnl - d.ai - d.commission) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const kinds: CostKind[] = ["ai_scan", "ai_review", "ai_learning", "commission"];
  return {
    ...range,
    scans: scans.length,
    noTrade: scans.filter((t) => t.status === "no_trade").length,
    approved: scans.filter((t) => t.approved).length,
    ordered: scans.filter((t) => t.ordered).length,
    closed: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: closed.length ? Math.round((wins.length / closed.length) * 100) : null,
    avgWin: wins.length ? r2(sum(wins) / wins.length) : null,
    avgLoss: losses.length ? r2(sum(losses) / losses.length) : null,
    pnl: r2(pnl),
    ai: r2(ai),
    commission: r2(commission),
    net: r2(pnl - ai - commission),
    costs: kinds.map((kind) => ({ kind, usd: r2(of((c) => c.kind === kind)), count: spent.filter((c) => c.kind === kind).length })),
    byDay,
  };
}
