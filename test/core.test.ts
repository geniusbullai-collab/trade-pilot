import { describe, expect, it } from "vitest";
import { atr, ema, rsi, sma, vwap } from "../src/analysis/indicators";
import { conditionMet, relativeVolume, type LiveValues } from "../src/analysis/kpis";
import { ruleScore } from "../src/analysis/screen";
import { num } from "../src/ibkr/market";
import { holdUntil, nyEpoch, requestWarnings, sizePlan, staleReason, tradingDays, validUntil, widenMaxEntry } from "../src/planner";
import { bracketOrders, bracketSpec, closeOrderBody } from "../src/orders";
import { marketOpen, nyClock } from "../src/market-hours";
import type { RawPlan } from "../src/ai/analyst";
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
    expect(p.rr).toBe(2.5);
    expect(p.problems).toEqual([]);
    const big = sizePlan(raw(), { budget: 20000, risk: "medium", instruments: "stocks", horizon: "intraday" });
    expect(big.quantity).toBe(199);
    expect(big.maxLoss).toBe(398);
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
