// Learning from results. After each session every shortlisted idea (approved or not) is replayed on IBKR's 5-minute
// bars with the same rules the live watch uses, so the desk learns from 3-5 ideas per scan rather than only from the
// few it traded. The results become a track record that goes into Claude's next shortlist.
//
// Limits: a replay sees 5-minute bars, not ticks; when one bar touches both stop and target it counts as the stop; it
// leaves out early exits. Nothing learned here can change the loss limits, the minimum reward:risk or the confirmations.

import type { Bar } from "./ibkr/market";
import { nyDate } from "./analysis/indicators";
import { computeKpis, conditionMet, liveValues } from "./analysis/kpis";
import type { Plan } from "./types";

export type Result = "target" | "stop" | "time" | "cancelled" | "not_triggered";
export interface Replay {
  result: Result;
  r: number | null; // result in units of the planned risk, before fees
  netR: number | null; // the same after about US$1 per order in commission
  entry?: number;
  exit?: number;
  enteredAt?: string;
}

export interface Outcome extends Replay {
  tradeId: string;
  idx: number;
  day: string; // New York day of the scan
  symbol: string;
  direction: "long" | "short";
  instrument: "stock" | "option";
  setup: string;
  score: number;
  mood: string;
  risk: string;
  horizon: string;
  picked: boolean;
  noTrade: boolean; // the AI advised standing aside on this scan
  approved: boolean;
}

const BAR = 5 * 60_000;
const FEE_ROUND_TRIP = 2; // IBKR's US$1 minimum per small stock order, in and out
const r2 = (x: number) => Math.round(x * 100) / 100 || 0;

/** 1R per share: from the worst allowed fill to the stop, which is what the position is sized on. */
const plannedRisk = (plan: Plan) => Math.abs((plan.maxEntry ?? plan.entry) - plan.stop);

/** A result in units of planned risk, before and after fees. */
export function inR(plan: Plan, entry: number, exit: number): { r: number; netR: number } {
  const risk = plannedRisk(plan);
  const r = ((plan.direction === "long" ? 1 : -1) * (exit - entry)) / risk;
  const fees = plan.instrument === "stock" && plan.quantity > 0 ? FEE_ROUND_TRIP / (plan.quantity * risk) : 0;
  return { r: r2(r), netR: r2(r - fees) };
}

/** What the plan would have done from `from` on. Undefined while it is still undecided or the bars are missing. */
export function replayPlan(plan: Plan, from: number, daily: Bar[], five: Bar[], spyDaily: Bar[], spyFive: Bar[], now = Date.now()): Replay | undefined {
  const long = plan.direction === "long";
  const risk = plannedRisk(plan);
  const validUntil = Date.parse(plan.validUntil);
  const holdUntil = Date.parse(plan.holdUntil);
  const done = five.filter((b) => b.t + BAR <= now);
  const start = done.findIndex((b) => b.t >= from);
  if (start < 0 || !(risk > 0)) return undefined;
  let entry: number | undefined;
  let enteredAt: string | undefined;
  const out = (result: Result, exit: number): Replay => {
    return { result, ...inR(plan, entry!, exit), entry, exit: r2(exit), enteredAt };
  };

  for (let i = start; i < done.length; i++) {
    const b = done[i];
    const end = b.t + BAR;
    if (entry === undefined) {
      if (end > validUntil) return { result: "not_triggered", r: null, netR: null };
      if (long ? b.l <= plan.invalidation : b.h >= plan.invalidation) return { result: "cancelled", r: null, netR: null };
      const inZone = long ? b.c <= plan.maxEntry && b.c > plan.stop : b.c >= plan.maxEntry && b.c < plan.stop;
      if (!inZone) continue;
      // Only what was known at this bar's close: daily bars up to that day, the last five sessions of 5-minute bars.
      const day = nyDate(b.t);
      const upTo = (bars: Bar[]) => {
        const seen = bars.filter((x) => x.t <= b.t);
        const days = [...new Set(seen.map((x) => nyDate(x.t)))].slice(-5);
        return seen.filter((x) => days.includes(nyDate(x.t)));
      };
      const dailyTo = (bars: Bar[]) => bars.filter((x) => nyDate(x.t) <= day);
      const k = computeKpis(plan.symbol, dailyTo(daily), upTo(five));
      const spy = plan.symbol === "SPY" ? k : computeKpis("SPY", dailyTo(spyDaily), upTo(spyFive));
      const v = liveValues(k, spy, end);
      if (plan.entryConditions.every((c) => conditionMet(c, v) === true)) {
        entry = b.c;
        enteredAt = new Date(end).toISOString();
      }
      continue;
    }
    if (long ? b.l <= plan.stop : b.h >= plan.stop) return out("stop", long ? Math.min(b.o, plan.stop) : Math.max(b.o, plan.stop));
    if (long ? b.h >= plan.target : b.l <= plan.target) return out("target", plan.target);
    if (end >= holdUntil) return out("time", b.c);
  }
  if (entry === undefined && now > validUntil + BAR) return { result: "not_triggered", r: null, netR: null };
  return undefined;
}

export interface Group {
  label: string;
  n: number; // independent cases: one per symbol, direction and day
  wins: number;
  avgR: number; // after fees
}

/** Rescans of one stock on one day are the same bet, so they count once (averaged). */
export function independent(rows: Outcome[]): { netR: number }[] {
  const groups = new Map<string, Outcome[]>();
  for (const o of rows) {
    if (o.netR === null) continue;
    const key = `${o.day}|${o.symbol}|${o.direction}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  return [...groups.values()].map((g) => ({ netR: g.reduce((s, o) => s + o.netR!, 0) / g.length }));
}

export function trackRecord(rows: Outcome[]) {
  const group = (label: string, f: (o: Outcome) => boolean): Group => {
    const g = independent(rows.filter(f));
    return { label, n: g.length, wins: g.filter((c) => c.netR > 0).length, avgR: g.length ? r2(g.reduce((s, c) => s + c.netR, 0) / g.length) : 0 };
  };
  const groups = [
    group("AI's own pick", (o) => o.picked),
    group("Other shortlisted ideas", (o) => !o.picked),
    group("Scans where AI said trade", (o) => !o.noTrade),
    group("Scans where AI said no trade", (o) => o.noTrade),
    group("Long", (o) => o.direction === "long"),
    group("Short", (o) => o.direction === "short"),
    group("Market risk-on", (o) => o.mood === "risk-on"),
    group("Market neutral", (o) => o.mood === "neutral"),
    group("Market risk-off", (o) => o.mood === "risk-off"),
    group("Intraday", (o) => o.horizon === "intraday"),
    group("1-5 days", (o) => o.horizon === "swing"),
    group("AI score 70 or more", (o) => o.score >= 70),
    group("AI score under 70", (o) => o.score < 70),
  ].filter((g) => g.n > 0);
  const count = (r: Result) => rows.filter((o) => o.result === r).length;
  return { ideas: rows.length, all: group("All ideas", () => true), groups, results: { target: count("target"), stop: count("stop"), time: count("time"), cancelled: count("cancelled"), not_triggered: count("not_triggered") } };
}
export type TrackRecord = ReturnType<typeof trackRecord>;

/** How much a number of independent cases can support. */
export const evidence = (n: number): "too early" | "early" | "useful" => (n < 10 ? "too early" : n < 30 ? "early" : "useful");

export interface Lesson {
  text: string;
  why: string;
}

/** The text Claude gets before it writes a new shortlist. Empty when there is nothing to learn from yet. */
export function trackRecordText(t: TrackRecord, lessons: Lesson[]): string {
  if (!t.ideas) return "";
  const g = (x: Group) => `${x.label}: ${x.n} cases, ${x.wins} won, average ${x.avgR}R after fees (${evidence(x.n)})`;
  return `YOUR TRACK RECORD (your past ideas replayed on 5-minute bars, rescans of one stock on one day counted once; R = the loss the position was sized for):
${g(t.all)}. Of ${t.ideas} ideas: ${t.results.target} hit target, ${t.results.stop} stopped out, ${t.results.time} ran to the time stop, ${t.results.cancelled} were cancelled before entry, ${t.results.not_triggered} never triggered.
${t.groups.map(g).join("\n")}
${lessons.length ? `Lessons you drew from it:\n${lessons.map((l) => `- ${l.text} (${l.why})`).join("\n")}\n` : ""}Weigh this by its size: "too early" is a hint at most, never a reason to force or drop a good setup by itself. It never changes the loss limit or the minimum reward:risk.`;
}
