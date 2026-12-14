// Turns Claude's raw plans into checked, sized plans. Every number the trader sees was computed or verified here.

import type { RawPlan } from "./ai/analyst";
import type { Market } from "./ibkr/market";
import { closeMinutes, isTradingDay, nyClock, OPEN_MIN } from "./market-hours";
import { RISK, type OptionPick, type Plan, type TradeRequest } from "./types";

const r2 = (x: number) => Math.round(x * 100) / 100;

/** Epoch ms of a New York wall-clock time. */
export function nyEpoch(date: string, minutes: number): number {
  const [y, m, d] = date.split("-").map(Number);
  for (const off of [4, 5]) {
    const t = Date.UTC(y, m - 1, d, 0, 0) + (minutes + off * 60) * 60_000;
    const c = nyClock(t);
    if (c.date === date && c.minutes === minutes) return t;
  }
  return Date.UTC(y, m - 1, d, 0, 0) + (minutes + 300) * 60_000;
}

/** The trading days from today (included if the market hasn't closed yet). */
export function tradingDays(count: number, now = Date.now()): string[] {
  const out: string[] = [];
  let t = now;
  for (let i = 0; out.length < count && i < 30; i++) {
    const c = nyClock(t);
    if (isTradingDay(c) && (i > 0 || c.minutes < closeMinutes(c))) out.push(c.date);
    t += 86_400_000;
  }
  return out;
}

/** When a plan that may wait `validMinutes` market minutes runs out. */
export function validUntil(validMinutes: number, now = Date.now()): string {
  const c = nyClock(now);
  const days = tradingDays(2, now);
  const today = days[0] === c.date && c.minutes >= OPEN_MIN;
  const startDay = days[0];
  const start = today ? nyEpoch(startDay, c.minutes) : nyEpoch(startDay, OPEN_MIN);
  const close = nyEpoch(startDay, closeMinutes(nyClock(start)));
  return new Date(Math.min(start + validMinutes * 60_000, close - 5 * 60_000)).toISOString();
}

/** Time stop: 10 minutes before the close on the last allowed day. */
export function holdUntil(holdDays: number, now = Date.now()): string {
  const days = tradingDays(Math.max(1, holdDays + 1), now);
  const day = days[Math.min(days.length - 1, Math.max(0, holdDays))];
  const c = nyClock(nyEpoch(day, 12 * 60));
  return new Date(nyEpoch(day, closeMinutes(c) - 10)).toISOString();
}

export function sizePlan(raw: RawPlan, req: TradeRequest, now = Date.now()): Plan {
  const p = RISK[req.risk];
  const long = raw.direction === "long";
  const problems: string[] = [];
  const entry = r2(raw.entry);
  let maxEntry = r2(raw.max_entry);
  if (long ? maxEntry < entry : maxEntry > entry) maxEntry = entry;
  const stop = r2(raw.stop);
  const target = r2(raw.target);
  if (long ? !(stop < entry && entry < target) : !(target < entry && entry < stop)) problems.push("Stop and target are on the wrong sides of the entry.");
  if (!p.allowShort && !long && raw.instrument === "stock") problems.push(`Short selling is off at ${p.label} risk.`);
  if (req.instruments === "stocks" && raw.instrument === "option") raw.instrument = "stock";
  if (req.instruments === "options") raw.instrument = "option";
  const riskPer = Math.abs(maxEntry - stop);
  const rewardPer = Math.abs(target - entry);
  const rr = Math.abs(entry - stop) > 0 ? rewardPer / Math.abs(entry - stop) : 0;
  if (rr < p.minRR - 0.05) problems.push(`Reward:risk ${rr.toFixed(2)} is under ${p.minRR} for ${p.label} risk.`);
  const lossCap = (req.budget * p.lossPctOfBudget) / 100;
  const quantity = riskPer > 0 ? Math.floor(Math.min(req.budget / maxEntry, lossCap / riskPer)) : 0;
  if (raw.instrument === "stock" && quantity < 1) problems.push("The budget is too small for this stop distance.");
  const hold = req.horizon === "intraday" ? 0 : Math.min(5, Math.max(1, Math.round(raw.hold_days)));
  return {
    symbol: raw.symbol.toUpperCase(),
    name: raw.name,
    direction: raw.direction,
    instrument: raw.instrument,
    setup: raw.setup,
    score: Math.round(raw.score),
    thesis: raw.thesis,
    marketFit: raw.market_fit,
    fundamentals: raw.fundamentals,
    risks: raw.risks,
    entry,
    maxEntry,
    stop,
    target,
    invalidation: r2(raw.invalidation),
    validUntil: validUntil(Math.min(390, Math.max(15, raw.valid_minutes)), now),
    holdUntil: holdUntil(hold, now),
    entryConditions: raw.entry_conditions,
    exitSignals: raw.exit_signals,
    quantity,
    cost: r2(quantity * entry),
    maxLoss: r2(quantity * Math.abs(entry - stop)),
    potentialProfit: r2(quantity * rewardPer),
    rr: r2(rr),
    problems,
  };
}

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** Choose a single call (long idea) or put (short idea) about 0.55 delta, past the holding period, and size it. */
export async function attachOption(m: Market, plan: Plan, req: TradeRequest, holdDays: number): Promise<Plan> {
  const right: "C" | "P" = plan.direction === "long" ? "C" : "P";
  const minExpiry = new Date(Date.now() + Math.max(7, holdDays * 2 + 6) * 86_400_000);
  const minYmd = minExpiry.toISOString().slice(0, 10).replace(/-/g, "");
  const months = await m.optionMonths(plan.symbol);
  const wanted = months.filter((mo) => {
    const idx = MONTHS.indexOf(mo.slice(0, 3));
    const year = 2000 + Number(mo.slice(3));
    return new Date(Date.UTC(year, idx + 1, 0)) >= minExpiry;
  });
  if (!wanted.length) return { ...plan, problems: [...plan.problems, "No listed options far enough out."] };
  const month = wanted[0];
  const strikes = await m.strikes(plan.symbol, month);
  const list = right === "C" ? strikes.call : strikes.put;
  const aim = plan.entry * (right === "C" ? 0.985 : 1.015); // slightly in the money: about 0.55 delta
  const strike = list.slice().sort((a, b) => Math.abs(a - aim) - Math.abs(b - aim))[0];
  if (!strike) return { ...plan, problems: [...plan.problems, "No option strikes found."] };
  let contracts = (await m.optionContracts(plan.symbol, month, strike, right)).filter((c) => c.expiry >= minYmd).sort((a, b) => a.expiry.localeCompare(b.expiry));
  if (!contracts.length && wanted[1]) contracts = (await m.optionContracts(plan.symbol, wanted[1], strike, right)).filter((c) => c.expiry >= minYmd).sort((a, b) => a.expiry.localeCompare(b.expiry));
  if (!contracts.length) return { ...plan, problems: [...plan.problems, "No option contract matched."] };
  const [q] = await m.optionQuotes([contracts[0]], plan.symbol, right);
  const mid = q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q.last;
  const problems = [...plan.problems];
  if (!(mid > 0)) problems.push("The option has no live price right now.");
  if (q.bid > 0 && (q.ask - q.bid) / mid > 0.15) problems.push(`The option's bid/ask spread is wide (${q.bid}/${q.ask}).`);
  const delta = Math.abs(q.delta) || 0.55;
  const stopPremium = r2(Math.max(0.05, mid - delta * Math.abs(plan.entry - plan.stop)));
  const targetPremium = r2(mid + delta * Math.abs(plan.target - plan.entry));
  const p = RISK[req.risk];
  const lossCap = (req.budget * p.lossPctOfBudget) / 100;
  const riskPer = (mid - stopPremium) * 100;
  const quantity = mid > 0 && riskPer > 0 ? Math.floor(Math.min(req.budget / ((q.ask || mid) * 100), lossCap / riskPer)) : 0;
  if (quantity < 1) problems.push("The budget is too small for one contract at this stop.");
  const exp = q.expiry;
  const option: OptionPick = {
    conid: q.conid,
    right,
    strike,
    expiry: exp,
    delta: r2(delta),
    premium: r2(mid),
    stopPremium,
    targetPremium,
    label: `${plan.symbol} ${exp.slice(4, 6)}/${exp.slice(6, 8)}/${exp.slice(2, 4)} ${strike}${right}`,
  };
  return {
    ...plan,
    option,
    quantity,
    cost: r2(quantity * mid * 100),
    maxLoss: r2(quantity * riskPer),
    potentialProfit: r2(quantity * (targetPremium - mid) * 100),
    problems,
  };
}
