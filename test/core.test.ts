import { describe, expect, it } from "vitest";
import { atr, ema, rsi, sma, vwap } from "../src/analysis/indicators";
import { conditionMet, relativeVolume, type LiveValues } from "../src/analysis/kpis";
import { ruleScore } from "../src/analysis/screen";
import { num } from "../src/ibkr/market";
import { entryBlock, holdUntil, nyEpoch, requestWarnings, sizePlan, staleReason, stockStopBroken, tradingDays, validUntil, widenMaxEntry } from "../src/planner";
import { bracketOrders, bracketSpec, closeOrderBody } from "../src/orders";
import { marketOpen, nyClock } from "../src/market-hours";
import { addDays, periodDays, periodInstants, summarize, type CostRow, type TradeRow } from "../src/journal";
import { moodOf, scanMarket, sessionOf } from "../src/analysis/screen";
import { IbkrError } from "../src/ibkr/client";
import { historySlot, type Market } from "../src/ibkr/market";
import { inR, replayPlan, trackRecord, trackRecordText, type Outcome } from "../src/learning";
import { reviewPrompt, type RawPlan } from "../src/ai/analyst";
import type { Kpis } from "../src/analysis/kpis";
import type { Plan } from "../src/types";
import type { Bar } from "../src/ibkr/market";

const bar = (t: number, c: number, v = 100, spread = 1): Bar => ({ t, o: c, h: c + spread, l: c - spread, c, v });

describe("indicators", () => {
  it("sma / ema", () => {
    expect(sma([1, 2, 3, 4], 2)).toBe(3.5);
    expect(ema([5, 5, 5, 5], 3)).toBe(5);
  });
  it("rsi is 100 on a straight rise and ~50 on alternation", () => {
    expect(rsi(Array.from({ length: 30 }, (_, i) => i + 1))).toBe(100);
    const alt = Array.from({ length: 60 }, (_, i) => (i % 2 ? 11 : 10));
    expect(rsi(alt)).toBeGreaterThan(40);
    expect(rsi(alt)).toBeLessThan(60);
  });
  it("atr of constant-range bars", () => {
    const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, 100, 1));
    expect(atr(bars)).toBeCloseTo(2, 5);
  });
  it("vwap weights by volume", () => {
    expect(vwap([bar(0, 10, 100, 0), bar(1, 20, 300, 0)])).toBeCloseTo(17.5, 5);
  });
  it("relative volume compares the same stretch of earlier days", () => {
    const day = (d: string, v: number) => Array.from({ length: 6 }, (_, i) => bar(new Date(`${d}T14:${30 + i * 5}:00Z`).getTime(), 100, v));
    const intraday = [...day("2026-12-08", 100), ...day("2026-12-09", 100), ...day("2026-12-10", 200).slice(0, 3)];
    expect(relativeVolume(intraday)).toBeCloseTo(2, 5);
  });
});

describe("IBKR number fields", () => {
  it("parses IBKR's formatted values", () => {
    expect(num("C123.45")).toBe(123.45);
    expect(num("1.2M")).toBe(1_200_000);
    expect(num("1,234")).toBe(1234);
    expect(num("-2.5%")).toBe(-2.5);
    expect(num("")).toBeNaN();
  });
});

describe("conditions", () => {
  const v = { price: 101, rsi14_5m: 55 } as LiveValues;
  it("above / below / between", () => {
    expect(conditionMet({ kpi: "price", op: "above", value: 100, label: "" }, v)).toBe(true);
    expect(conditionMet({ kpi: "price", op: "below", value: 100, label: "" }, v)).toBe(false);
    expect(conditionMet({ kpi: "rsi14_5m", op: "between", value: 60, value2: 50, label: "" }, v)).toBe(true);
    expect(conditionMet({ kpi: "rel_volume", op: "above", value: 1, label: "" }, v)).toBeNull();
  });
});

describe("market clock", () => {
  it("knows New York hours", () => {
    expect(marketOpen(new Date("2026-12-14T15:00:00Z").getTime())).toBe(true); // Mon 10:00 ET
    expect(marketOpen(new Date("2026-12-14T21:30:00Z").getTime())).toBe(false); // 16:30 ET
    expect(marketOpen(new Date("2026-12-25T15:00:00Z").getTime())).toBe(false); // holiday
    expect(nyClock(new Date("2026-07-01T13:30:00Z").getTime()).minutes).toBe(9 * 60 + 30); // EDT
  });
  it("converts New York wall time to epoch in both seasons", () => {
    expect(new Date(nyEpoch("2026-12-14", 570)).toISOString()).toBe("2026-12-14T14:30:00.000Z");
    expect(new Date(nyEpoch("2026-07-01", 570)).toISOString()).toBe("2026-07-01T13:30:00.000Z");
  });
  it("plans wait within one session and time stops land before the close", () => {
    const fri = new Date("2026-12-11T20:30:00Z").getTime(); // Fri 15:30 ET
    expect(validUntil(120, fri)).toBe("2026-12-11T20:55:00.000Z");
    const sat = new Date("2026-12-12T15:00:00Z").getTime();
    expect(tradingDays(1, sat)).toEqual(["2026-12-14"]);
    expect(validUntil(60, sat)).toBe("2026-12-14T15:30:00.000Z");
    expect(holdUntil(0, fri)).toBe("2026-12-11T20:50:00.000Z");
    expect(holdUntil(2, fri)).toBe("2026-12-15T20:50:00.000Z");
  });
});

const raw = (over: Partial<RawPlan> = {}): RawPlan => ({
  symbol: "abc",
  name: "ABC Corp",
  direction: "long",
  instrument: "stock",
  setup: "pullback",
  score: 70,
  thesis: "",
  market_fit: "",
  fundamentals: "",
  risks: [],
  entry: 100,
  max_entry: 100.5,
  stop: 98,
  target: 105,
  invalidation: 97.5,
  valid_minutes: 120,
  hold_days: 0,
  entry_conditions: [],
  exit_signals: [],
  ...over,
});

describe("plan sizing", () => {
  it("sizes by the loss cap and the budget", () => {
    // medium: 4% of $2,000 = $80 max loss; worst risk per share 100.5 - 98 = 2.5 -> 32 shares; budget allows 19.
    const p = sizePlan(raw(), { budget: 2000, risk: "medium", instruments: "stocks", horizon: "intraday" });
    expect(p.quantity).toBe(19);
    expect(p.rr).toBe(1.8); // shown at the worst allowed fill, 100.5
    expect(p.problems).toEqual([]);
    const big = sizePlan(raw(), { budget: 20000, risk: "medium", instruments: "stocks", horizon: "intraday" });
    expect(big.quantity).toBe(199);
    expect(big.maxLoss).toBe(497.5);
  });
  it("refuses wrong sides, poor reward:risk and shorts at low risk", () => {
    expect(sizePlan(raw({ stop: 101 }), { budget: 2000, risk: "medium", instruments: "stocks", horizon: "intraday" }).problems.length).toBeGreaterThan(0);
    expect(sizePlan(raw({ target: 102 }), { budget: 2000, risk: "low", instruments: "stocks", horizon: "intraday" }).problems.join()).toMatch(/Reward:risk/);
    expect(sizePlan(raw({ direction: "short", stop: 102, target: 95, max_entry: 99.5 }), { budget: 2000, risk: "low", instruments: "stocks", horizon: "intraday" }).problems.join()).toMatch(/Short/);
  });
  it("scores a clean long setup above a short one", () => {
    const k = { trend1d: "up", price: 100, sma200: 90, emaTrend5mPct: 0.1, vwapDistPct: 0.3, rsi1d: 58, relVolume: 1.8, distResistancePct: 6, distSupportPct: 2, atrPct: 2, macdHist1d: 0.2, changePct: 1 } as never;
    expect(ruleScore(k, "long").score).toBeGreaterThan(ruleScore(k, "short").score);
  });
});

describe("fixes from the 2026-12-15 session", () => {
  const req = { budget: 300, risk: "low" as const, instruments: "stocks" as const, horizon: "intraday" as const };
  const now = new Date("2026-12-15T14:32:00Z").getTime();
  it("refuses to approve a plan the market has already left", () => {
    const p = sizePlan(raw({ symbol: "DIS", entry: 134.45, max_entry: 134.55, stop: 133.75, target: 135.9, invalidation: 133.6 }), req, now);
    expect(staleReason(p, 134.1, now)).toBeUndefined();
    expect(staleReason(p, 133.5, now + 21 * 60_000)).toMatch(/past the cancel level/);
    expect(staleReason(p, 133.7, now)).toMatch(/past the stop/);
    expect(staleReason(p, 136, now)).toMatch(/at the target/);
    expect(staleReason(p, 134.1, now + 5 * 3600_000)).toMatch(/run out/);
    expect(staleReason(p, NaN, now)).toMatch(/no live price/);
  });
  it("widens the entry only while reward:risk and the budget still hold", () => {
    expect(widenMaxEntry(true, 100, 100.05, 98, 106, 2, 3)).toBe(100.45); // 0.15 ATR
    expect(widenMaxEntry(true, 100, 100.05, 98, 104.3, 2, 3)).toBe(100.1); // reward:risk 2 is reached at 100.10
    expect(widenMaxEntry(true, 100, 100.05, 98, 106, 2, 3, 100.2)).toBe(100.2); // budget
    expect(widenMaxEntry(false, 100, 99.95, 102, 94, 2, 3)).toBe(99.55);
    expect(widenMaxEntry(true, 100, 100.05, 98, 106, 2, NaN)).toBe(100.05);
  });
  it("keeps the price band as wide as the order, and the loss inside the cap", () => {
    const band = [{ kpi: "price" as const, op: "between" as const, value: 99.9, value2: 100.05, label: "x" }];
    const p = sizePlan(raw({ max_entry: 100.05, target: 106, entry_conditions: band }), { ...req, budget: 5000 }, now, 3);
    expect(p.maxEntry).toBe(100.45);
    expect(p.entryConditions[0]).toMatchObject({ value: 99.9, value2: 100.45, label: "Price between 99.9 and 100.45" });
    expect(p.quantity * (p.maxEntry - p.stop)).toBeLessThanOrEqual(100); // 2% of 5,000
  });
  it("does not show share counts on an option idea, and warns on tiny option budgets", () => {
    const p = sizePlan(raw({ instrument: "option" }), { ...req, instruments: "options", risk: "medium" }, now);
    expect([p.quantity, p.cost, p.maxLoss]).toEqual([0, 0, 0]);
    expect(p.problems).toEqual([]);
    expect(requestWarnings({ ...req, instruments: "options", risk: "medium" })[0]).toMatch(/US\$12.*0\.22.*US\$1400/);
    expect(requestWarnings({ ...req, budget: 2000, instruments: "options", risk: "medium" })).toEqual([]);
  });
});

describe("journal and costs", () => {
  const tue = new Date("2026-12-15T18:00:00Z").getTime();
  it("turns periods into New York days", () => {
    expect(periodDays("day", "", "", tue)).toEqual({ from: "2026-12-15", to: "2026-12-15" });
    expect(periodDays("week", "", "", tue)).toEqual({ from: "2026-12-14", to: "2026-12-15" });
    expect(periodDays("week", "", "", new Date("2026-12-20T18:00:00Z").getTime()).from).toBe("2026-12-14"); // Sunday
    expect(periodDays("month", "", "", tue).from).toBe("2026-12-01");
    expect(periodDays("ytd", "", "", tue).from).toBe("2026-01-01");
    expect(periodDays("day", "", "", new Date("2026-12-16T03:00:00Z").getTime()).from).toBe("2026-12-15"); // 10 pm ET
    expect(() => periodDays("custom", "2026-12-15", "2026-12-01", tue)).toThrow(/before/);
    expect(() => periodDays("custom", "2026-02-31", "2026-12-01", tue)).toThrow(/Pick/);
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(periodInstants({ from: "2026-03-08", to: "2026-03-08" })).toEqual({ start: "2026-03-08T05:00:00.000Z", end: "2026-03-09T04:00:00.000Z" }); // 23-hour day
  });
  it("books P&L on the day a trade closed and costs on the day they were spent", () => {
    const t = (o: Partial<TradeRow>): TradeRow => ({ id: "a", createdAt: "2026-12-14T15:00:00.000Z", status: "closed", closedAt: "2026-12-15T15:00:00.000Z", pnl: 5, approved: true, ordered: true, ...o });
    const c = (o: Partial<CostRow>): CostRow => ({ at: "2026-12-14T15:00:00.000Z", kind: "ai_scan", tradeId: "a", usd: 0.7, detail: "", ...o });
    const trades = [t({}), t({ id: "b", createdAt: "2026-12-15T15:00:00.000Z", pnl: -3 }), t({ id: "c", createdAt: "2026-12-15T16:00:00.000Z", status: "no_trade", closedAt: null, pnl: null, approved: false, ordered: false })];
    const costs = [c({}), c({ at: "2026-12-15T15:00:00.000Z", usd: 0.8 }), c({ at: "2026-12-15T15:01:00.000Z", kind: "commission", usd: 2 })];
    expect(summarize(trades, costs, { from: "2026-12-15", to: "2026-12-15" })).toMatchObject({ scans: 2, noTrade: 1, closed: 2, wins: 1, winRate: 50, pnl: 2, ai: 0.8, commission: 2, net: -0.8 });
    const week = summarize(trades, costs, { from: "2026-12-14", to: "2026-12-15" });
    expect(week).toMatchObject({ scans: 3, ai: 1.5, net: -1.5 });
    expect(week.byDay).toEqual([{ date: "2026-12-14", pnl: 0, ai: 0.7, commission: 0, net: -0.7 }, { date: "2026-12-15", pnl: 2, ai: 0.8, commission: 2, net: -0.8 }]);
  });
});

describe("learning", () => {
  const T0 = new Date("2026-12-14T15:00:00Z").getTime(); // 10:00 ET
  const five = (cs: [number, number, number][]) => cs.map(([hi, lo, c], i): Bar => ({ t: T0 + i * 300_000, o: c, h: hi, l: lo, c, v: 100 }));
  const daily = Array.from({ length: 5 }, (_, i) => bar(new Date(`2026-12-0${i + 4}T14:30:00Z`).getTime(), 100));
  const req = { budget: 2000, risk: "medium" as const, instruments: "stocks" as const, horizon: "intraday" as const };
  const plan = sizePlan(raw({ entry: 100, max_entry: 100.5, stop: 98, target: 105, invalidation: 97.5, entry_conditions: [{ kpi: "price", op: "above", value: 100, value2: null, label: "" }] }), req, T0);
  const run = (cs: [number, number, number][], now = T0 + 86_400_000) => replayPlan(plan, T0, daily, five(cs), daily, five(cs), now);
  it("replays target, stop, cancel and no entry", () => {
    expect(run([[100, 99, 99.5], [100.4, 99.6, 100.2], [105.2, 100, 105]])).toMatchObject({ result: "target", entry: 100.2, r: 1.92 });
    expect(run([[100.4, 99.6, 100.2], [105.2, 97.9, 100]])).toMatchObject({ result: "stop", r: -0.88 }); // both touched: the stop counts
    expect(run([[99.8, 97.4, 99]])).toEqual({ result: "cancelled", r: null, netR: null });
    expect(run([[99.8, 99, 99.5]])).toMatchObject({ result: "not_triggered" });
  });
  it("leaves undecided ideas open and takes fees off small positions", () => {
    expect(run([[100.4, 99.6, 100.2], [101, 100, 100.6]], T0 + 600_000)).toBeUndefined();
    expect(run([[99.8, 99, 99.5]], T0 + 300_000)).toBeUndefined();
    const one = { ...plan, quantity: 1 };
    const res = replayPlan(one, T0, daily, five([[100.4, 99.6, 100.2], [105.2, 100, 105]]), daily, five([[100.4, 99.6, 100.2], [105.2, 100, 105]]), T0 + 86_400_000)!;
    expect(res.r! - res.netR!).toBeCloseTo(0.8, 5); // US$2 of fees on US$2.50 of risk
  });
  it("counts rescans of one stock on one day once, and calls small samples what they are", () => {
    const o = (x: Partial<Outcome>): Outcome => ({ result: "stop", r: -1, netR: -1, tradeId: "a", idx: 0, day: "2026-12-14", symbol: "DIS", direction: "long", instrument: "stock", setup: "", score: 60, mood: "risk-off", risk: "low", horizon: "intraday", picked: true, noTrade: false, approved: false, ...x });
    const rec = trackRecord([o({}), o({ tradeId: "b" }), o({ symbol: "AMZN", result: "target", r: 2, netR: 2, picked: false }), o({ symbol: "V", result: "cancelled", r: null, netR: null })]);
    expect(rec.ideas).toBe(4);
    expect(rec.all).toMatchObject({ n: 2, wins: 1, avgR: 0.5 });
    expect(trackRecordText(rec, [])).toMatch(/2 cases, 1 won, average 0.5R after fees \(too early\)/);
    expect(trackRecordText(trackRecord([]), [])).toBe("");
  });
});

describe("risk units", () => {
  it("a stop after the worst allowed fill costs 1R, long and short", () => {
    expect(inR({ direction: "long", instrument: "stock", quantity: 4, entry: 100, maxEntry: 100.5, stop: 98 } as Plan, 100.5, 98)).toEqual({ r: -1, netR: -1.2 });
    expect(inR({ direction: "short", instrument: "stock", quantity: 8, entry: 33.75, maxEntry: 33.56, stop: 33.95 } as Plan, 33.56, 33.95).r).toBe(-1);
  });
  it("warns before a paid scan when fees would eat the risk", () => {
    const q = { risk: "medium" as const, instruments: "stocks" as const, horizon: "intraday" as const };
    expect(requestWarnings({ ...q, budget: 300 })[0]).toMatch(/fees of about US\$2 would take 44%.*US\$550/);
    expect(requestWarnings({ ...q, budget: 550 })).toEqual([]);
    expect(requestWarnings({ ...q, budget: 300, horizon: "swing" })).toEqual([]);
    expect(requestWarnings({ ...q, budget: 300, risk: "low", horizon: "swing" })[0]).toMatch(/US\$400/);
  });
});

describe("market scan", () => {
  const DAY = 86_400_000;
  const t0 = new Date("2026-12-17T15:00:00Z").getTime();
  const bars = (n: number, step: number, range: number): Bar[] => Array.from({ length: n }, (_, i) => ({ t: t0 - (n - i) * step, o: 100, h: 100 + range / 2, l: 100 - range / 2, c: 100, v: 5_000_000 }));
  const fake = (wild: string[], broken: string[], flaky: string[]) => {
    const tries: Record<string, number> = {};
    const q = (symbol: string) => ({ symbol, histVol: wild.includes(symbol) && symbol < "WK" ? 200 : 30, last: 100, priorClose: 99, changePct: wild.includes(symbol) ? 25 : 1, volume: 1e7, avgVolume: 1e7, bid: 100, ask: 100.1 });
    return {
      quotes: async (s: string[]) => Object.fromEntries(s.map((x) => [x, q(x)])),
      scanner: async () => [...wild, "CALMA"],
      releaseLines: async () => undefined,
      bars: async (s: string, _p: string, b: string) => {
        tries[s] = (tries[s] ?? 0) + 1;
        if (broken.includes(s) || (flaky.includes(s) && tries[s] === 1)) throw new IbkrError("429");
        return b === "1d" ? bars(250, DAY, wild.includes(s) ? 15 : 2) : bars(200, 300_000, 0.5);
      },
    } as unknown as Market;
  };
  it("wild movers take no place, a refused chart is retried, and a lost one is reported", async () => {
    const wild = Array.from({ length: 20 }, (_, i) => `W${String.fromCharCode(65 + i)}`);
    const res = await scanMarket(fake(wild, ["AAPL"], ["CALMA"]), { budget: 500, risk: "medium", instruments: "stocks", horizon: "intraday" }, async () => undefined);
    expect(res.candidates).toHaveLength(10);
    expect(res.candidates.some((c) => wild.includes(c.symbol))).toBe(false);
    expect(res.missed).toEqual(["AAPL"]);
  }, 60_000);
  it("never asks IBKR for more than three histories at once", async () => {
    let now = 0, most = 0;
    await Promise.allSettled(Array.from({ length: 8 }, (_, i) => historySlot(async () => {
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 1200));
      now--;
      if (i % 4 === 0) throw new Error("x");
    })));
    expect(most).toBe(3);
  }, 20_000);
  it("tells today's session from the longer trend", () => {
    const k = (changePct: number, vwapDistPct: number) => ({ price: 90, sma200: 100, trend1d: "down", changePct, vwapDistPct }) as Kpis;
    expect(moodOf(k(2.7, 0.5), k(3, 0.4))).toBe("risk-off");
    expect(sessionOf(k(2.7, 0.5), k(3, 0.4))).toBe("rising");
    expect(sessionOf(k(-1, -0.5), k(-2, -0.4))).toBe("falling");
    expect(sessionOf(k(1, -0.5), k(2, 0.4))).toBe("mixed");
  });
});

describe("orders", () => {
  it("builds a long bracket with exits on the other side", () => {
    const p = sizePlan(raw(), { budget: 2000, risk: "medium", instruments: "stocks", horizon: "intraday" });
    const o = bracketOrders(bracketSpec(p, 123, 100.2, 19, "tp-x"));
    expect(o[0]).toMatchObject({ conid: 123, side: "BUY", orderType: "LMT", price: 100.2, quantity: 19, tif: "DAY", cOID: "tp-x" });
    expect(o[1]).toMatchObject({ side: "SELL", orderType: "STP", auxPrice: 98, parentId: "tp-x", tif: "GTC" });
    expect(o[2]).toMatchObject({ side: "SELL", orderType: "LMT", price: 105, parentId: "tp-x" });
  });
  it("short stock opens with SELL and closes with BUY; options always open with BUY", () => {
    const p = sizePlan(raw({ direction: "short", stop: 102, target: 95, max_entry: 99.5, invalidation: 102.5 }), { budget: 2000, risk: "high", instruments: "stocks", horizon: "intraday" });
    const s = bracketSpec(p, 1, 99.8, 5, "c");
    expect(s.openSide).toBe("SELL");
    expect(bracketOrders(s)[1].side).toBe("BUY");
    expect(closeOrderBody({ conid: 1, qty: 5, openSide: "SELL" }, false, 0, "z")).toMatchObject({ side: "BUY", orderType: "MKT" });
    const opt = { ...p, instrument: "option" as const, option: { conid: 9, right: "P" as const, strike: 100, expiry: "20270115", delta: 0.5, premium: 3, stopPremium: 2, targetPremium: 5.5, label: "" } };
    const os = bracketSpec(opt, 1, 3.1, 2, "o");
    expect(os).toMatchObject({ conid: 9, openSide: "BUY", stop: 2, target: 5.5 });
    expect(closeOrderBody({ conid: 9, qty: 2, openSide: "BUY" }, true, 2.95, "z")).toMatchObject({ side: "SELL", orderType: "LMT", price: 2.95 });
  });
});

describe("managing an option trade", () => {
  const put = { symbol: "NKE", direction: "short", instrument: "option", setup: "Breakdown", thesis: "Weak.", entry: 33.75, maxEntry: 33.56, stop: 33.95, target: 32.85, holdUntil: "2026-12-15T20:50:00.000Z" } as Plan;
  const call = { ...put, direction: "long", maxEntry: 33.9, stop: 33.5, target: 35 } as Plan;
  it("rechecks the stock price at the go-ahead", () => {
    expect(entryBlock(put, 33.7)).toBeUndefined();
    expect(entryBlock(put, 33.5)).toMatch(/not chasing/);
    expect(entryBlock(put, 33.95)).toMatch(/through the stop/);
    expect(entryBlock(call, 33.95)).toMatch(/not chasing/);
    expect(entryBlock(call, 33.5)).toMatch(/through the stop/);
    expect(entryBlock(call, 0)).toMatch(/no live price/);
  });
  it("sees the stock break the plan's stop, on the right side", () => {
    expect([33.94, 33.95, 34.2].map((p) => stockStopBroken(put, p))).toEqual([false, true, true]);
    expect([33.51, 33.5, 33].map((p) => stockStopBroken(call, p))).toEqual([false, true, true]);
    expect(stockStopBroken(call, 0)).toBe(false);
  });
  it("keeps option premiums and stock prices apart in the AI review", () => {
    const k = { symbol: "NKE", price: 33.6 } as Kpis;
    const text = reviewPrompt(put, k, undefined, { stockEntry: 33.7, stockStop: 33.95, minutesHeld: 30, option: { label: "NKE 12/24/26 34.5P", qty: 1, paid: 1.79, now: 1.85, stop: 1.56, target: 2.35 } });
    expect(text).toContain("with the STOCK at 33.7");
    expect(text).toContain("STOCK levels: stop 33.95, target 32.85");
    expect(text).toContain("paid 1.79, now 1.85, stop order at 1.56, take-profit at 2.35");
    expect(text).not.toContain("move_stop (");
    expect(reviewPrompt(put, k, undefined, { stockEntry: 33.7, stockStop: 33.95, minutesHeld: 30 })).toContain("move_stop (");
  });
});
