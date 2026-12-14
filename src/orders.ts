// IBKR order bodies for Trade Pilot's brackets: the entry plus a protective stop and a take-profit that rest at IBKR
// as soon as the entry fills (the two exits cancel each other).

import type { Plan } from "./types";

const r2 = (x: number) => Math.round(x * 100) / 100;

export interface BracketSpec {
  conid: number;
  qty: number;
  entryLimit: number;
  stop: number;
  target: number;
  /** BUY for long stock and for every option (calls and puts are bought); SELL to open a short stock position. */
  openSide: "BUY" | "SELL";
  cOID: string;
}

export function bracketSpec(plan: Plan, conid: number, entryLimit: number, qty: number, cOID: string): BracketSpec {
  if (plan.instrument === "option" && plan.option) {
    return { conid: plan.option.conid, qty, entryLimit: r2(entryLimit), stop: plan.option.stopPremium, target: plan.option.targetPremium, openSide: "BUY", cOID };
  }
  return { conid, qty, entryLimit: r2(entryLimit), stop: plan.stop, target: plan.target, openSide: plan.direction === "long" ? "BUY" : "SELL", cOID };
}

export function bracketOrders(b: BracketSpec): Record<string, unknown>[] {
  const exitSide = b.openSide === "BUY" ? "SELL" : "BUY";
  return [
    { conid: b.conid, orderType: "LMT", side: b.openSide, price: b.entryLimit, quantity: b.qty, tif: "DAY", outsideRTH: false, cOID: b.cOID },
    { conid: b.conid, orderType: "STP", side: exitSide, price: r2(b.stop), auxPrice: r2(b.stop), quantity: b.qty, tif: "GTC", outsideRTH: false, parentId: b.cOID, cOID: `${b.cOID}-stop` },
    { conid: b.conid, orderType: "LMT", side: exitSide, price: r2(b.target), quantity: b.qty, tif: "GTC", outsideRTH: false, parentId: b.cOID, cOID: `${b.cOID}-target` },
  ];
}

export function stopOrderBody(b: { conid: number; qty: number; openSide: "BUY" | "SELL" }, stop: number): Record<string, unknown> {
  return { conid: b.conid, orderType: "STP", side: b.openSide === "BUY" ? "SELL" : "BUY", price: r2(stop), auxPrice: r2(stop), quantity: b.qty, tif: "GTC", outsideRTH: false };
}

/** Closing order: market for stock; for an option a limit at the bid (marketable, without a market order's risk). */
export function closeOrderBody(b: { conid: number; qty: number; openSide: "BUY" | "SELL" }, option: boolean, bid: number, cOID: string): Record<string, unknown> {
  const side = b.openSide === "BUY" ? "SELL" : "BUY";
  if (option) return { conid: b.conid, orderType: "LMT", side, price: r2(Math.max(0.01, bid)), quantity: b.qty, tif: "DAY", outsideRTH: false, cOID };
  return { conid: b.conid, orderType: "MKT", side, quantity: b.qty, tif: "DAY", outsideRTH: false, cOID };
}
